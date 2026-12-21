import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseM3U } from "./lib/m3u-parser.js";
import { validateStreamUrl } from "./lib/url-validator.js";
import {
  authenticateXtreamAndCategories,
  fetchFullXtreamCatalog,
  fetchXtreamPlaylist,
  fetchXtreamSection,
  fetchXtreamSeriesInfo,
  fetchXtreamVodInfo,
  normalizeXtreamServerUrl
} from "./lib/xtream.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, "public");
const PARSER_FILE = path.resolve(__dirname, "lib", "m3u-parser.js");
const XTREAM_CONFIG_FILE = path.resolve(__dirname, "xtream-config.json");
const CACHE_DIR = path.resolve(__dirname, "cache");

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_M3U_BYTES = 10 * 1024 * 1024;
const MAX_XTREAM_BYTES = 128 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20000;
const XTREAM_TIMEOUT_MS = 60000;
const PROXY_CONNECT_TIMEOUT_MS = 20000;
const PROXY_BODY_TIMEOUT_MS = 25000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes) {
  if (req && "body" in req && req.body !== undefined) {
    let preBody;
    try {
      preBody = req.body;
    } catch {
      throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
    }
    if (typeof preBody === "string") {
      if (Buffer.byteLength(preBody, "utf8") > maxBytes) {
        throw Object.assign(new Error("Request body exceeds maximum size."), { statusCode: 413 });
      }
      try {
        return JSON.parse(preBody || "{}");
      } catch {
        throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
      }
    }
    if (Buffer.isBuffer(preBody)) {
      if (preBody.length > maxBytes) {
        throw Object.assign(new Error("Request body exceeds maximum size."), { statusCode: 413 });
      }
      try {
        return JSON.parse(preBody.toString("utf8") || "{}");
      } catch {
        throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
      }
    }
    if (preBody && typeof preBody === "object") {
      return preBody;
    }
  }
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body exceeds maximum size."), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
  }
}

async function readTextWithLimit(response, maxBytes) {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error("Playlist exceeds 10 MiB limit."), { statusCode: 413 });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function serveStaticFile(res, filePath, contentTypeOverride = null) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = contentTypeOverride || MIME_TYPES[ext] || "application/octet-stream";
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.length,
      "X-Content-Type-Options": "nosniff"
    });
    res.end(data);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    sendJson(res, 500, { error: "Failed to read asset" });
  }
}

async function handleFetchM3u(req, res, fetchImpl) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const check = validateStreamUrl(body.url);
  if (!check.ok) {
    sendJson(res, 400, { error: check.error });
    return;
  }

  try {
    const upstream = await fetchImpl(check.url, {
      method: "GET",
      headers: {
        "User-Agent": "IPTV-Smart-Player-Web/0.1",
        Accept: "application/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });

    if (!upstream.ok) {
      sendJson(res, 502, {
        error: `Upstream returned HTTP ${upstream.status} ${upstream.statusText}`
      });
      return;
    }

    const text = await readTextWithLimit(upstream, MAX_M3U_BYTES);
    const parsed = parseM3U(text);
    sendJson(res, 200, {
      url: upstream.url || check.url,
      contentType: upstream.headers.get("content-type") || "text/plain",
      text,
      parsed
    });
  } catch (err) {
    if (err && err.statusCode === 413) {
      sendJson(res, 413, { error: err.message });
      return;
    }
    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    sendJson(res, isTimeout ? 504 : 502, {
      error: isTimeout ? "Upstream playlist request timed out." : `Failed to fetch playlist: ${err.message}`
    });
  }
}

const MAX_PLAYLIST_REWRITE_BYTES = 2 * 1024 * 1024;
const MEDIA_TOKEN_TTL_MS = 60 * 60 * 1000;
const EPHEMERAL_FALLBACK_KEY = crypto.randomBytes(32);

function resolveMediaTokenKey(preset, env) {
  const explicitSecret = typeof env?.SESSION_SECRET === "string" ? env.SESSION_SECRET.trim() : "";
  if (explicitSecret) {
    return crypto.createHash("sha256").update(`session:${explicitSecret}`).digest();
  }
  if (preset?.serverUrl && preset?.username && preset?.password) {
    const base = canonicalBaseUrl(preset.serverUrl);
    return crypto
      .createHash("sha256")
      .update(`netfilla-seg-key|${base}|${preset.username}|${preset.password}|${preset.output || "m3u8"}`)
      .digest();
  }
  return EPHEMERAL_FALLBACK_KEY;
}

function encryptMediaToken(targetUrl, secretKey) {
  const iv = crypto.randomBytes(12);
  const payload = JSON.stringify({ u: targetUrl, e: Date.now() + MEDIA_TOKEN_TTL_MS });
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey, iv);
  const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("hex");
}

function decryptMediaToken(token, secretKey) {
  if (typeof token !== "string" || token.length < 60 || token.length > 8192 || !/^[a-f0-9]+$/i.test(token)) {
    return null;
  }
  try {
    const raw = Buffer.from(token, "hex");
    if (raw.length < 30) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey, iv);
    decipher.setAuthTag(tag);
    const jsonText = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed.u !== "string" || typeof parsed.e !== "number" || Date.now() > parsed.e) {
      return null;
    }
    const check = validateStreamUrl(parsed.u);
    return check.ok ? check.url : null;
  } catch {
    return null;
  }
}

function clampRangeHeader(rawRange, maxBytes, { forceRangeIfMissing = false } = {}) {
  if (!maxBytes || maxBytes <= 0) {
    return rawRange || null;
  }
  if (!rawRange) {
    return forceRangeIfMissing ? `bytes=0-${maxBytes - 1}` : null;
  }
  const rangeStr = String(rawRange).trim();
  const m = rangeStr.match(/^bytes\s*=\s*(\d+)\s*-\s*(\d*)\s*$/i);
  if (m) {
    const start = Number(m[1]);
    const hasEnd = m[2] !== "";
    const requestedEnd = hasEnd ? Number(m[2]) : Infinity;
    if (!Number.isFinite(start) || start < 0 || (hasEnd && (!Number.isFinite(requestedEnd) || requestedEnd < start))) {
      return rangeStr;
    }
    const clampedEnd = Math.min(requestedEnd, start + maxBytes - 1);
    return `bytes=${start}-${clampedEnd}`;
  }
  const suffixMatch = rangeStr.match(/^bytes\s*=\s*-(\d+)\s*$/i);
  if (suffixMatch) {
    const suffixLen = Number(suffixMatch[1]);
    if (Number.isFinite(suffixLen) && suffixLen > maxBytes) {
      return `bytes=-${maxBytes}`;
    }
  }
  return rangeStr;
}

function toTokenSegmentPath(rawRef, baseUrl, tokenKey) {
  let resolved;
  try {
    resolved = new URL(rawRef, baseUrl).toString();
  } catch {
    return rawRef;
  }
  const check = validateStreamUrl(resolved);
  if (!check.ok) return rawRef;
  let ext = "";
  try {
    const parsed = new URL(check.url);
    const m = parsed.pathname.match(/(\.[a-zA-Z0-9]{2,6})$/);
    if (m) ext = m[1].toLowerCase();
  } catch {
    ext = "";
  }
  const token = encryptMediaToken(check.url, tokenKey);
  return `/api/play/seg/${token}${ext}`;
}

function rewriteM3u8Manifest(text, baseUrl, tokenKey) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
          return `URI="${toTokenSegmentPath(uri, baseUrl, tokenKey)}"`;
        });
      }
      return toTokenSegmentPath(trimmed, baseUrl, tokenKey);
    })
    .join("\n");
}

async function pipeUpstreamMedia(
  req,
  res,
  targetUrl,
  fetchImpl,
  {
    exposeFinalUrl = true,
    rewriteHlsForPlay = false,
    tokenKey = null,
    clampRangeBytes = 0,
    forceRangeIfMissing = false,
    compatMime = "",
    isVercel = false
  } = {}
) {
  const controller = new AbortController();
  let connectTimer = null;
  let idleTimer = null;
  const clearAllTimers = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const armConnectTimer = () => {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = setTimeout(
      () => controller.abort(Object.assign(new Error("Upstream connect timeout"), { isTimeout: true })),
      PROXY_CONNECT_TIMEOUT_MS
    );
  };
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => controller.abort(Object.assign(new Error("Upstream stream idle timeout"), { isTimeout: true })),
      PROXY_BODY_TIMEOUT_MS
    );
  };

  const onResClose = () => {
    clearAllTimers();
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on("close", onResClose);

  try {
    const isHeadRequest = req.method === "HEAD";
    const headers = {
      "User-Agent": "VLC/3.0.20 LibVLC/3.0.20",
      Accept: "*/*",
      "Accept-Encoding": "identity"
    };
    const effectiveRange = isHeadRequest
      ? clampRangeHeader(req.headers.range, 1, { forceRangeIfMissing: true })
      : clampRangeHeader(req.headers.range, clampRangeBytes, { forceRangeIfMissing });
    if (effectiveRange) {
      headers.Range = effectiveRange;
    }

    const TRANSIENT_STATUSES = new Set([502, 503, 504, 520, 521, 522, 524]);
    let upstream = null;
    let lastFetchErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      armConnectTimer();
      try {
        upstream = await fetchImpl(targetUrl, {
          // IPTV servers (e.g. XUI/Xtream) frequently reject HTTP HEAD with 520/reset; always probe via GET Range bytes=0-0
          method: "GET",
          headers,
          redirect: "follow",
          signal: controller.signal
        });
        clearTimeout(connectTimer);
        connectTimer = null;
        if (attempt === 0 && TRANSIENT_STATUSES.has(upstream.status) && !controller.signal.aborted) {
          try {
            await upstream.body?.cancel?.();
          } catch {
            // ignore cancel error
          }
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        lastFetchErr = null;
        break;
      } catch (fetchErr) {
        clearTimeout(connectTimer);
        connectTimer = null;
        lastFetchErr = fetchErr;
        if (attempt === 0 && !controller.signal.aborted && !res.destroyed) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        throw fetchErr;
      }
    }
    if (!upstream) {
      throw lastFetchErr || new Error("No response from upstream media server.");
    }

    const finalUrl = upstream.url || targetUrl;
    const contentType = upstream.headers.get("content-type") || "";
    if (!exposeFinalUrl && !upstream.ok) {
      try {
        await upstream.body?.cancel?.();
      } catch {
        // ignore cancel failures
      }
      const safeStatus = upstream.status === 404 || upstream.status === 416 ? upstream.status : 502;
      if (isHeadRequest) {
        res.writeHead(safeStatus, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": 0,
          "Cache-Control": "no-store"
        });
        res.end();
        return;
      }
      const cloudBlocked = isVercel && (upstream.status === 403 || upstream.status >= 520);
      const errMsg = cloudBlocked
        ? `Upstream stream unavailable (HTTP ${upstream.status}). The IPTV media server may be blocking cloud hosting IPs — try Retry, Copy Link for VLC, or running locally.`
        : `Upstream stream unavailable (HTTP ${upstream.status}).`;
      sendJson(res, safeStatus, {
        error: errMsg,
        upstreamStatus: upstream.status,
        ...(cloudBlocked ? { cloudBlocked: true } : {})
      });
      return;
    }

    const isM3u8 =
      rewriteHlsForPlay &&
      tokenKey &&
      upstream.ok &&
      !isHeadRequest &&
      (/mpegurl/i.test(contentType) || finalUrl.split("?")[0].toLowerCase().endsWith(".m3u8"));

    if (isM3u8 && upstream.body) {
      armIdleTimer();
      const rawText = await readTextWithLimit(upstream, MAX_PLAYLIST_REWRITE_BYTES);
      clearTimeout(idleTimer);
      idleTimer = null;
      const rewritten = rewriteM3u8Manifest(rawText, finalUrl, tokenKey);
      const buf = Buffer.from(rewritten, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Content-Length": buf.length,
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store"
      });
      res.end(buf);
      return;
    }

    const outHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": exposeFinalUrl
        ? "Content-Length, Content-Range, Content-Type, Accept-Ranges, X-Final-Url"
        : "Content-Length, Content-Range, Content-Type, Accept-Ranges",
      "Cache-Control": "no-store"
    };
    if (exposeFinalUrl) {
      outHeaders["X-Final-Url"] = finalUrl;
    }

    for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(key);
      if (value) {
        outHeaders[key] = value;
      }
    }
    // Normalize non-standard IPTV Accept-Ranges headers (e.g. "0-1147840527") to RFC 9110 "bytes"
    if (outHeaders["accept-ranges"]) {
      if (!/^none$/i.test(String(outHeaders["accept-ranges"]).trim())) {
        outHeaders["accept-ranges"] = "bytes";
      }
    } else if (upstream.status === 206 || outHeaders["content-range"]) {
      outHeaders["accept-ranges"] = "bytes";
    }
    if (compatMime === "webm" && /^video\/x-matroska/i.test(outHeaders["content-type"] || "")) {
      outHeaders["content-type"] = "video/webm";
    }

    if (isHeadRequest) {
      try {
        await upstream.body?.cancel?.();
      } catch {
        // ignore cancel failures
      }
      let headStatus = upstream.status;
      if (headStatus === 206 && !req.headers.range) {
        headStatus = 200;
        const cr = outHeaders["content-range"] || "";
        const totalMatch = cr.match(/\/(\d+)\s*$/);
        if (totalMatch) {
          outHeaders["content-length"] = totalMatch[1];
        } else {
          delete outHeaders["content-length"];
        }
        delete outHeaders["content-range"];
      }
      res.writeHead(headStatus, outHeaders);
      res.end();
      return;
    }

    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    armIdleTimer();
    nodeStream.on("data", armIdleTimer);
    await pipeline(nodeStream, res, { signal: controller.signal });
    clearAllTimers();
  } catch (err) {
    clearAllTimers();
    const isTimeout = Boolean(err?.isTimeout || controller.signal.reason?.isTimeout || String(err?.message || "").includes("timeout"));
    const clientAborted =
      !isTimeout &&
      (res.destroyed ||
        res.writableEnded ||
        err?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
        err?.name === "AbortError");
    if (res.headersSent) {
      if (!res.destroyed) res.destroy();
      return;
    }
    if (!clientAborted) {
      const prefix = isTimeout ? "Upstream stream timed out" : `Proxy request failed: ${err.message}`;
      sendJson(res, isTimeout ? 504 : 502, {
        error: isVercel && !isTimeout
          ? `${prefix}. Your IPTV host may be blocking or throttling cloud proxy IPs — try Retry, Copy Link, or running locally.`
          : prefix,
        ...(isVercel ? { cloudBlocked: true } : {})
      });
    }
  } finally {
    clearAllTimers();
    res.off("close", onResClose);
  }
}

async function handleProxyStream(req, res, requestUrl, fetchImpl) {
  const targetParam = requestUrl.searchParams.get("url");
  const check = validateStreamUrl(targetParam);
  if (!check.ok) {
    sendJson(res, 400, { error: check.error });
    return;
  }
  await pipeUpstreamMedia(req, res, check.url, fetchImpl, { exposeFinalUrl: true });
}

async function readXtreamPresetFile(configPath = XTREAM_CONFIG_FILE, env = process.env) {
  const envUrl = typeof env?.XTREAM_SERVER_URL === "string" ? env.XTREAM_SERVER_URL.trim() : "";
  const envUser = typeof env?.XTREAM_USERNAME === "string" ? env.XTREAM_USERNAME.trim() : "";
  const envPass = typeof env?.XTREAM_PASSWORD === "string" ? env.XTREAM_PASSWORD.trim() : "";
  if (envUrl && envUser && envPass) {
    const profileName =
      typeof env?.XTREAM_PROFILE_NAME === "string" && env.XTREAM_PROFILE_NAME.trim()
        ? env.XTREAM_PROFILE_NAME.trim()
        : "NetFilla";
    return {
      profileName,
      serverUrl: envUrl,
      username: envUser,
      password: envPass,
      output: env?.XTREAM_OUTPUT === "ts" ? "ts" : "m3u8"
    };
  }

  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.serverUrl === "string" &&
      parsed.serverUrl.trim() &&
      typeof parsed.username === "string" &&
      parsed.username.trim() &&
      typeof parsed.password === "string" &&
      parsed.password.trim()
    ) {
      return {
        profileName: typeof parsed.profileName === "string" && parsed.profileName.trim() ? parsed.profileName.trim() : "",
        serverUrl: parsed.serverUrl.trim(),
        username: parsed.username.trim(),
        password: parsed.password.trim(),
        output: parsed.output === "ts" ? "ts" : "m3u8"
      };
    }
  } catch {
    // Missing or malformed optional preset file
  }
  return null;
}

async function resolveXtreamCredentials(body, configPath = XTREAM_CONFIG_FILE, env = process.env) {
  if (body && body.usePreset) {
    const preset = await readXtreamPresetFile(configPath, env);
    if (!preset) {
      throw Object.assign(new Error("No manual preset configured in environment or xtream-config.json."), { statusCode: 404 });
    }
    return {
      serverUrl: preset.serverUrl,
      username: preset.username,
      password: preset.password,
      output: body.output === "ts" ? "ts" : preset.output
    };
  }
  return {
    serverUrl: body?.serverUrl,
    username: body?.username,
    password: body?.password,
    output: body?.output === "ts" ? "ts" : "m3u8"
  };
}

async function handleFetchXtream(req, res, fetchImpl) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const result = await fetchXtreamPlaylist(
      {
        serverUrl: body.serverUrl,
        username: body.username,
        password: body.password,
        output: body.output === "ts" ? "ts" : "m3u8",
        includeVod: Boolean(body.includeVod)
      },
      {
        fetchImpl,
        readTextWithLimit,
        maxBytes: MAX_M3U_BYTES,
        timeoutMs: FETCH_TIMEOUT_MS
      }
    );
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to import Xtream Codes playlist."
    });
  }
}

function getCacheKey(baseUrl, username, output) {
  return crypto
    .createHash("sha256")
    .update(`${baseUrl}|${String(username || "").toLowerCase()}|${output}`)
    .digest("hex")
    .slice(0, 24);
}

function createEmptyCatalog() {
  return {
    liveCategories: [],
    liveChannels: [],
    vodCategories: [],
    movies: [],
    seriesCategories: [],
    series: []
  };
}

function computeTopLatestMovies(movies, count = 18) {
  if (!Array.isArray(movies) || movies.length === 0) return [];
  const top = [];
  for (let i = 0; i < movies.length; i += 1) {
    const item = movies[i];
    const added = item.added || 0;
    if (top.length < count) {
      top.push(item);
      if (top.length === count) top.sort((a, b) => (b.added || 0) - (a.added || 0));
    } else if (added > (top[top.length - 1].added || 0)) {
      top[top.length - 1] = item;
      for (let j = top.length - 1; j > 0 && (top[j].added || 0) > (top[j - 1].added || 0); j -= 1) {
        [top[j], top[j - 1]] = [top[j - 1], top[j]];
      }
    }
  }
  return top.sort((a, b) => (b.added || 0) - (a.added || 0));
}

const TRENDING_CAT_RE = /\b(?:trending|popular|most[\s_-]*viewed|top[\s_-]*(?:10|rated|movies|hits)|box[\s_-]*office|blockbuster)\b/i;
const RECENT_CURATED_CAT_RE = /(?:2025|2026|netflix|prime|hotstar|4k[\s_-]*ultra[\s_-]*hd)/i;
const NON_FEATURE_CAT_RE = /\b(?:naat|naats|songs|wwe|explained)\b/i;

function scoreTrendingMovie(item, maxAdded) {
  const cat = String(item?.categoryName || "");
  const rating = Math.max(0, Math.min(10, Number(item?.rating) || 0));
  const added = Math.max(0, Number(item?.added) || 0);
  let score = 0;

  if (NON_FEATURE_CAT_RE.test(cat)) score -= 50;
  if (TRENDING_CAT_RE.test(cat)) score += 18;
  else if (RECENT_CURATED_CAT_RE.test(cat)) score += 12;

  score += rating * 2.5;
  if (maxAdded > 0 && added > 0) {
    if (maxAdded >= 1_000_000_000) {
      const ageDays = Math.max(0, (maxAdded - added) / 86400);
      score += 35 * Math.exp(-ageDays / 180);
    } else {
      score += (added / maxAdded) * 35;
    }
  }
  if (item?.poster) score += 4;
  return score;
}

function computeTrendingMovies(movies, count = 10) {
  if (!Array.isArray(movies) || movies.length === 0) return [];
  let maxAdded = 0;
  for (let i = 0; i < movies.length; i += 1) {
    const a = Number(movies[i]?.added) || 0;
    if (a > maxAdded) maxAdded = a;
  }
  const top = [];
  for (let i = 0; i < movies.length; i += 1) {
    const item = movies[i];
    const score = scoreTrendingMovie(item, maxAdded);
    const added = Number(item?.added) || 0;
    const rec = { item, score, added };
    if (top.length < count) {
      top.push(rec);
      if (top.length === count) {
        top.sort((a, b) => (b.score - a.score) || (b.added - a.added));
      }
    } else {
      const tail = top[top.length - 1];
      if (rec.score > tail.score || (rec.score === tail.score && rec.added > tail.added)) {
        top[top.length - 1] = rec;
        for (let j = top.length - 1; j > 0; j -= 1) {
          const cur = top[j];
          const prev = top[j - 1];
          if (cur.score > prev.score || (cur.score === prev.score && cur.added > prev.added)) {
            top[j] = prev;
            top[j - 1] = cur;
          } else {
            break;
          }
        }
      }
    }
  }
  return top
    .sort((a, b) => (b.score - a.score) || (b.added - a.added))
    .map((entry) => entry.item);
}

function refreshEntryDerived(entry) {
  entry.trendingMovies = computeTrendingMovies(entry.catalog.movies, 10);
  entry.latestMovies = computeTopLatestMovies(entry.catalog.movies, 18);
  entry.topSeries = entry.catalog.series.slice(0, 10);
  entry.counts = {
    movies: entry.catalog.movies.length,
    series: entry.catalog.series.length,
    liveChannels: entry.catalog.liveChannels.length
  };
}

function getCredDigest(baseUrl, username, password, output) {
  return crypto
    .createHash("sha256")
    .update(`${baseUrl}|${String(username || "")}|${String(password || "")}|${output}`)
    .digest("hex");
}

function createMemoryEntry(baseUrl, output) {
  const entry = {
    updatedAt: new Date().toISOString(),
    baseUrl,
    output,
    credDigest: "",
    accountInfo: null,
    catalog: createEmptyCatalog(),
    categoryCache: new Map(),
    trendingMovies: [],
    latestMovies: [],
    topSeries: [],
    counts: { movies: 0, series: 0, liveChannels: 0 }
  };
  return entry;
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeAtomicJson(filePath, payload) {
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(payload));
  await fs.rename(tmpFile, filePath);
}

async function writeSectionCacheFile(cacheDir, key, section, payload) {
  if (!cacheDir) return;
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    await writeAtomicJson(path.join(cacheDir, `${key}.${section}.json`), payload);
  } catch {
    // Non-fatal cache write failure
  }
}

async function loadCachedCatalog(cacheDir, baseUrl, username, output) {
  if (!cacheDir) return null;
  const key = getCacheKey(baseUrl, username, output);
  const [meta, vod, series, live] = await Promise.all([
    readJsonSafe(path.join(cacheDir, `${key}.meta.json`)),
    readJsonSafe(path.join(cacheDir, `${key}.vod.json`)),
    readJsonSafe(path.join(cacheDir, `${key}.series.json`)),
    readJsonSafe(path.join(cacheDir, `${key}.live.json`))
  ]);

  if (meta || vod || series || live) {
    const catalog = createEmptyCatalog();
    if (meta) {
      if (Array.isArray(meta.liveCategories)) catalog.liveCategories = meta.liveCategories;
      if (Array.isArray(meta.vodCategories)) catalog.vodCategories = meta.vodCategories;
      if (Array.isArray(meta.seriesCategories)) catalog.seriesCategories = meta.seriesCategories;
    }
    if (vod && Array.isArray(vod.items)) catalog.movies = vod.items;
    if (series && Array.isArray(series.items)) catalog.series = series.items;
    if (live && Array.isArray(live.items)) catalog.liveChannels = live.items;
    return {
      updatedAt: vod?.updatedAt || series?.updatedAt || live?.updatedAt || meta?.updatedAt || new Date().toISOString(),
      baseUrl,
      output,
      credDigest: typeof meta?.credDigest === "string" ? meta.credDigest : "",
      accountInfo: meta?.accountInfo || null,
      catalog
    };
  }

  const legacy = await readJsonSafe(path.join(cacheDir, `${key}.json`));
  if (legacy && legacy.catalog) {
    return legacy;
  }
  return null;
}

async function getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, username, output) {
  const key = getCacheKey(baseUrl, username, output);
  let entry = memoryCatalogs.get(key);
  if (entry) return entry;

  const cached = await loadCachedCatalog(cacheDir, baseUrl, username, output);
  entry = createMemoryEntry(baseUrl, output);
  if (cached) {
    entry.updatedAt = cached.updatedAt || entry.updatedAt;
    entry.credDigest = cached.credDigest || "";
    entry.accountInfo = cached.accountInfo || null;
    entry.catalog = { ...createEmptyCatalog(), ...cached.catalog };
    refreshEntryDerived(entry);
  }
  memoryCatalogs.set(key, entry);
  return entry;
}

function canonicalBaseUrl(rawUrl) {
  const check = normalizeXtreamServerUrl(rawUrl);
  return check.ok ? check.baseUrl : rawUrl;
}

async function findVlcExecutable(customPath) {
  const candidates = [
    customPath,
    process.env.VLC_PATH,
    "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
    "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe"
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

function sendCachedAuthResponse(res, entry, { baseUrl, output, categories, summaryOnly }) {
  const payload = {
    ok: true,
    cached: true,
    cachedAt: entry.updatedAt,
    baseUrl,
    output,
    accountInfo: entry.accountInfo,
    categories
  };
  if (summaryOnly) {
    payload.counts = entry.counts;
    payload.homePreview = {
      trendingMovies: entry.trendingMovies || [],
      latestMovies: entry.latestMovies,
      topSeries: entry.topSeries
    };
  } else {
    payload.catalog = entry.catalog;
  }
  sendJson(res, 200, payload);
}

function sanitizeImageUrl(rawUrl, creds) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  if (creds?.username && rawUrl.includes(creds.username)) return "";
  if (creds?.password && rawUrl.includes(creds.password)) return "";
  if (creds?.serverUrl) {
    try {
      const host = new URL(canonicalBaseUrl(creds.serverUrl)).hostname.toLowerCase();
      const imgHost = new URL(rawUrl).hostname.toLowerCase();
      if (host && imgHost === host) return "";
    } catch {
      // ignore invalid URL
    }
  }
  return rawUrl;
}

function sanitizeMediaItem(item, creds, defaultOutput = "m3u8") {
  if (!item) return item;
  const poster = sanitizeImageUrl(item.poster, creds);
  const backdrop = sanitizeImageUrl(item.backdrop, creds);
  const logo = sanitizeImageUrl(item.logo, creds);
  let url = "";
  const urlMatch = typeof item.url === "string"
    ? item.url.match(/\/(movie|series|live)\/[^/]+\/[^/]+\/([A-Za-z0-9_-]+)\.([A-Za-z0-9]{1,8})(?:[?#]|$)/i)
    : null;
  if (urlMatch) {
    url = `/api/play/${urlMatch[1].toLowerCase()}/${encodeURIComponent(urlMatch[2])}.${urlMatch[3].toLowerCase()}`;
  } else if (item.mediaType === "movie" && item.id) {
    const ext = String(item.ext || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4";
    url = `/api/play/movie/${encodeURIComponent(String(item.id))}.${ext}`;
  } else if (item.mediaType === "live" && item.id) {
    const ext = defaultOutput === "ts" ? "ts" : "m3u8";
    url = `/api/play/live/${encodeURIComponent(String(item.id))}.${ext}`;
  } else if (typeof item.url === "string" && !creds?.username?.trim()?.length) {
    url = item.url;
  }
  return {
    ...item,
    ...(item.poster !== undefined ? { poster } : {}),
    ...(item.backdrop !== undefined ? { backdrop } : {}),
    ...(item.logo !== undefined ? { logo } : {}),
    url
  };
}

function buildBackendPlayUrl(type, id, ext, preset) {
  const baseUrl = canonicalBaseUrl(preset.serverUrl);
  const safeId = encodeURIComponent(String(id));
  const safeExt = String(ext).replace(/[^a-zA-Z0-9]/g, "") || "mp4";
  const u = encodeURIComponent(preset.username);
  const p = encodeURIComponent(preset.password);
  return `${baseUrl}/${type}/${u}/${p}/${safeId}.${safeExt}`;
}

function resolvePlayPathToUpstreamUrl(rawPath, preset) {
  if (typeof rawPath !== "string" || !preset) return null;
  const m = rawPath.match(/^\/api\/play\/(movie|series|live)\/([A-Za-z0-9_-]+)\.([A-Za-z0-9]{1,8})$/);
  if (!m) return null;
  return buildBackendPlayUrl(m[1], decodeURIComponent(m[2]), m[3], preset);
}

async function authenticateAndLoadEntry(creds, { forceRefresh = false, fetchImpl, cacheDir, memoryCatalogs }) {
  const serverCheck = normalizeXtreamServerUrl(creds.serverUrl);
  const safeOutput = creds.output === "ts" ? "ts" : "m3u8";
  const userTrim = typeof creds.username === "string" ? creds.username.trim() : "";
  const passTrim = typeof creds.password === "string" ? creds.password.trim() : "";

  if (!forceRefresh && serverCheck.ok && userTrim && passTrim) {
    const preEntry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, serverCheck.baseUrl, userTrim, safeOutput);
    const expectedDigest = getCredDigest(serverCheck.baseUrl, userTrim, passTrim, safeOutput);
    const totalPreCached = preEntry.counts.movies + preEntry.counts.series + preEntry.counts.liveChannels;
    if (totalPreCached > 0 && preEntry.credDigest === expectedDigest) {
      return {
        cached: true,
        baseUrl: serverCheck.baseUrl,
        output: safeOutput,
        entry: preEntry,
        categories: {
          liveCategories: preEntry.catalog.liveCategories,
          vodCategories: preEntry.catalog.vodCategories,
          seriesCategories: preEntry.catalog.seriesCategories
        }
      };
    }
  }

  const auth = await authenticateXtreamAndCategories(creds, {
    fetchImpl,
    maxBytes: MAX_XTREAM_BYTES,
    connectTimeoutMs: 25000
  });

  const key = getCacheKey(auth.baseUrl, creds.username, auth.output);
  const credDigest = getCredDigest(auth.baseUrl, userTrim, passTrim, auth.output);
  let entry;
  if (forceRefresh) {
    entry = createMemoryEntry(auth.baseUrl, auth.output);
    memoryCatalogs.set(key, entry);
  } else {
    entry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, auth.baseUrl, creds.username, auth.output);
  }

  entry.credDigest = credDigest;
  entry.accountInfo = auth.accountInfo;
  if (auth.categories.liveCategories.length) entry.catalog.liveCategories = auth.categories.liveCategories;
  if (auth.categories.vodCategories.length) entry.catalog.vodCategories = auth.categories.vodCategories;
  if (auth.categories.seriesCategories.length) entry.catalog.seriesCategories = auth.categories.seriesCategories;
  refreshEntryDerived(entry);

  await writeSectionCacheFile(cacheDir, key, "meta", {
    updatedAt: entry.updatedAt,
    baseUrl: auth.baseUrl,
    output: auth.output,
    credDigest,
    accountInfo: auth.accountInfo,
    vodCategories: entry.catalog.vodCategories,
    seriesCategories: entry.catalog.seriesCategories,
    liveCategories: entry.catalog.liveCategories
  });

  const totalCached = entry.counts.movies + entry.counts.series + entry.counts.liveChannels;
  if (!forceRefresh && totalCached > 0) {
    return {
      cached: true,
      baseUrl: auth.baseUrl,
      output: auth.output,
      entry,
      categories: auth.categories
    };
  }

  entry.updatedAt = new Date().toISOString();
  return {
    cached: false,
    baseUrl: auth.baseUrl,
    output: auth.output,
    entry,
    categories: auth.categories
  };
}

async function handleXtreamAuth(req, res, fetchImpl, configPath, cacheDir, memoryCatalogs, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const out = await authenticateAndLoadEntry(creds, {
      forceRefresh: Boolean(body.forceRefresh),
      fetchImpl,
      cacheDir,
      memoryCatalogs
    });
    if (out.cached) {
      sendCachedAuthResponse(res, out.entry, {
        baseUrl: out.baseUrl,
        output: out.output,
        categories: out.categories,
        summaryOnly: Boolean(body.summaryOnly)
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      cached: false,
      baseUrl: out.baseUrl,
      output: out.output,
      accountInfo: out.entry.accountInfo,
      categories: out.categories,
      counts: out.entry.counts,
      homePreview: { trendingMovies: [], latestMovies: [], topSeries: [] }
    });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to authenticate with Xtream Codes server."
    });
  }
}

async function syncSectionWithCache(
  creds,
  { section, categories = [], categoryId = null, fetchImpl, cacheDir, memoryCatalogs, syncLocks = null }
) {
  const baseUrl = canonicalBaseUrl(creds.serverUrl);
  const key = getCacheKey(baseUrl, creds.username, creds.output);
  const lockKey = `${key}:${section}:${categoryId || "ALL"}`;

  const runSync = async () => {
    const result = await fetchXtreamSection(
      {
        ...creds,
        section,
        categories,
        categoryId: categoryId || null
      },
      {
        fetchImpl,
        maxBytes: MAX_XTREAM_BYTES,
        connectTimeoutMs: 25000,
        idleTimeoutMs: XTREAM_TIMEOUT_MS
      }
    );

    const resolvedBase = result.baseUrl || baseUrl;
    const entry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, resolvedBase, creds.username, creds.output);

    if (!categoryId) {
      if (result.section === "vod") {
        entry.catalog.movies = result.items;
        if (Array.isArray(categories) && categories.length) entry.catalog.vodCategories = categories;
      } else if (result.section === "series") {
        entry.catalog.series = result.items;
        if (Array.isArray(categories) && categories.length) entry.catalog.seriesCategories = categories;
      } else if (result.section === "live") {
        entry.catalog.liveChannels = result.items;
        if (Array.isArray(categories) && categories.length) entry.catalog.liveCategories = categories;
      }
      entry.updatedAt = new Date().toISOString();
      refreshEntryDerived(entry);
      await writeSectionCacheFile(cacheDir, key, result.section, {
        updatedAt: entry.updatedAt,
        items: result.items
      });
    } else {
      entry.categoryCache.set(`${result.section}:${categoryId}`, result.items);
    }

    return { result, baseUrl: resolvedBase, entry };
  };

  if (!syncLocks) return runSync();
  if (syncLocks.has(lockKey)) return syncLocks.get(lockKey);
  const promise = runSync().finally(() => syncLocks.delete(lockKey));
  syncLocks.set(lockKey, promise);
  return promise;
}

async function handleXtreamSection(req, res, fetchImpl, configPath, cacheDir, memoryCatalogs, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES * 8);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const { result, baseUrl, entry } = await syncSectionWithCache(creds, {
      section: body.section,
      categories: body.categories || [],
      categoryId: body.categoryId || null,
      fetchImpl,
      cacheDir,
      memoryCatalogs
    });

    if (body.summaryOnly) {
      sendJson(res, 200, {
        ok: true,
        section: result.section,
        baseUrl,
        categoryId: result.categoryId,
        count: result.items.length,
        counts: entry.counts,
        ...(result.section === "vod" && !body.categoryId
          ? { trendingMovies: entry.trendingMovies || [], latestMovies: entry.latestMovies }
          : {}),
        ...(result.section === "series" && !body.categoryId ? { topSeries: entry.topSeries } : {})
      });
      return;
    }

    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to load Xtream section."
    });
  }
}

function filterCatalogItems(list, categoryId, qLower) {
  const filterCat = Boolean(categoryId && categoryId !== "ALL");
  if (!filterCat && !qLower) return list;
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (filterCat && item.categoryId !== categoryId) continue;
    if (qLower) {
      const nameMatch = (item.name || "").toLowerCase().includes(qLower);
      const catMatch = (item.categoryName || "").toLowerCase().includes(qLower);
      if (!nameMatch && !catMatch) continue;
    }
    out.push(item);
  }
  return out;
}

async function browseEntryCatalog(creds, body, { fetchImpl, cacheDir, memoryCatalogs }) {
  const baseUrl = canonicalBaseUrl(creds.serverUrl);
  const entry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, creds.username, creds.output);
  const qLower = typeof body.q === "string" ? body.q.trim().toLowerCase() : "";
  const limit = Math.max(1, Math.min(Number(body.limit) || 36, 100));
  const offset = Math.max(0, Number(body.offset) || 0);

  if (body.section === "all") {
    if (!qLower) {
      return { ok: true, movies: [], series: [], liveChannels: [], total: 0 };
    }
    const perBucket = Math.min(limit, 30);
    const movies = filterCatalogItems(entry.catalog.movies, "ALL", qLower).slice(0, perBucket);
    const series = filterCatalogItems(entry.catalog.series, "ALL", qLower).slice(0, perBucket);
    const liveChannels = filterCatalogItems(entry.catalog.liveChannels, "ALL", qLower).slice(0, Math.min(limit, 24));
    return {
      ok: true,
      movies,
      series,
      liveChannels,
      total: movies.length + series.length + liveChannels.length
    };
  }

  const section = body.section;
  if (section !== "vod" && section !== "series" && section !== "live") {
    throw Object.assign(new Error("Invalid section. Use 'vod', 'series', 'live', or 'all'."), { statusCode: 400 });
  }

  const categoryId = body.categoryId ? String(body.categoryId) : "ALL";
  let sourceList =
    section === "vod"
      ? entry.catalog.movies
      : section === "series"
        ? entry.catalog.series
        : entry.catalog.liveChannels;

  let preFilteredCategory = false;
  if (sourceList.length === 0 && categoryId !== "ALL") {
    const catKey = `${section}:${categoryId}`;
    let catItems = entry.categoryCache.get(catKey);
    if (!catItems) {
      const defaultCats =
        section === "vod"
          ? entry.catalog.vodCategories
          : section === "series"
            ? entry.catalog.seriesCategories
            : entry.catalog.liveCategories;
      const fetched = await fetchXtreamSection(
        {
          ...creds,
          section,
          categories: Array.isArray(body.categories) && body.categories.length ? body.categories : defaultCats,
          categoryId
        },
        {
          fetchImpl,
          maxBytes: MAX_XTREAM_BYTES,
          connectTimeoutMs: 25000,
          idleTimeoutMs: XTREAM_TIMEOUT_MS
        }
      );
      catItems = fetched.items;
      entry.categoryCache.set(catKey, catItems);
    }
    sourceList = catItems;
    preFilteredCategory = true;
  }

  const filtered = filterCatalogItems(sourceList, preFilteredCategory ? "ALL" : categoryId, qLower);
  const sortMode = typeof body.sort === "string" ? body.sort : "default";
  let ordered = filtered;
  if (sortMode === "latest") {
    ordered = [...filtered].sort((a, b) => (Number(b.added) || 0) - (Number(a.added) || 0));
  } else if (sortMode === "rating") {
    ordered = [...filtered].sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  } else if (sortMode === "az") {
    ordered = [...filtered].sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  }
  const items = ordered.slice(offset, offset + limit);
  return {
    ok: true,
    section,
    categoryId,
    total: ordered.length,
    offset,
    limit,
    hasMore: offset + items.length < ordered.length,
    items
  };
}

async function handleXtreamBrowse(req, res, fetchImpl, configPath, cacheDir, memoryCatalogs, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES * 4);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const result = await browseEntryCatalog(creds, body, { fetchImpl, cacheDir, memoryCatalogs });
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to browse Xtream catalog."
    });
  }
}

async function handleCatalogBootstrap(req, res, requestUrl, { fetchImpl, configPath, cacheDir, memoryCatalogs, vlcPathOverride, env }) {
  const vlcPath = await findVlcExecutable(vlcPathOverride);
  const preset = await readXtreamPresetFile(configPath, env);
  if (!preset) {
    sendJson(res, 200, {
      configured: false,
      profileName: "NetFilla",
      vlcAvailable: Boolean(vlcPath)
    });
    return;
  }

  try {
    const forceRefresh = requestUrl.searchParams.get("refresh") === "1";
    const out = await authenticateAndLoadEntry(preset, {
      forceRefresh,
      fetchImpl,
      cacheDir,
      memoryCatalogs
    });
    sendJson(res, 200, {
      configured: true,
      profileName: preset.profileName || "NetFilla",
      cached: out.cached,
      vlcAvailable: Boolean(vlcPath),
      counts: out.entry.counts,
      categories: out.categories,
      homePreview: {
        trendingMovies: (out.entry.trendingMovies || []).map((m) => sanitizeMediaItem(m, preset, out.output)),
        latestMovies: out.entry.latestMovies.map((m) => sanitizeMediaItem(m, preset, out.output)),
        topSeries: out.entry.topSeries.map((s) => sanitizeMediaItem(s, preset, out.output))
      }
    });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      configured: true,
      profileName: preset.profileName || "NetFilla",
      error: "Could not connect to catalog backend right now."
    });
  }
}

async function handleCatalogSync(req, res, { fetchImpl, configPath, cacheDir, memoryCatalogs, syncLocks, env }) {
  const preset = await readXtreamPresetFile(configPath, env);
  if (!preset) {
    sendJson(res, 503, { error: "Catalog source is not configured on the server." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    if (body.section === "fallback") {
      const result = await fetchFullXtreamCatalog(preset, {
        fetchImpl,
        readTextWithLimit,
        maxBytes: MAX_XTREAM_BYTES,
        timeoutMs: XTREAM_TIMEOUT_MS
      });
      const baseUrl = result.baseUrl || canonicalBaseUrl(preset.serverUrl);
      const output = result.output || preset.output;
      const key = getCacheKey(baseUrl, preset.username, output);
      const entry = createMemoryEntry(baseUrl, output);
      entry.credDigest = getCredDigest(baseUrl, preset.username, preset.password, output);
      entry.catalog = { ...createEmptyCatalog(), ...result.catalog };
      refreshEntryDerived(entry);
      memoryCatalogs.set(key, entry);
      await Promise.all([
        writeSectionCacheFile(cacheDir, key, "meta", {
          updatedAt: entry.updatedAt,
          baseUrl,
          output,
          credDigest: entry.credDigest,
          vodCategories: entry.catalog.vodCategories,
          seriesCategories: entry.catalog.seriesCategories,
          liveCategories: entry.catalog.liveCategories
        }),
        writeSectionCacheFile(cacheDir, key, "vod", { updatedAt: entry.updatedAt, items: entry.catalog.movies }),
        writeSectionCacheFile(cacheDir, key, "series", { updatedAt: entry.updatedAt, items: entry.catalog.series }),
        writeSectionCacheFile(cacheDir, key, "live", { updatedAt: entry.updatedAt, items: entry.catalog.liveChannels })
      ]);
      sendJson(res, 200, {
        ok: true,
        counts: entry.counts,
        categories: {
          liveCategories: entry.catalog.liveCategories,
          vodCategories: entry.catalog.vodCategories,
          seriesCategories: entry.catalog.seriesCategories
        },
        homePreview: {
          trendingMovies: (entry.trendingMovies || []).map((m) => sanitizeMediaItem(m, preset, output)),
          latestMovies: entry.latestMovies.map((m) => sanitizeMediaItem(m, preset, output)),
          topSeries: entry.topSeries.map((s) => sanitizeMediaItem(s, preset, output))
        }
      });
      return;
    }

    const baseUrl = canonicalBaseUrl(preset.serverUrl);
    let entryPre = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, preset.username, preset.output);
    let defaultCats =
      body.section === "vod"
        ? entryPre.catalog.vodCategories
        : body.section === "series"
          ? entryPre.catalog.seriesCategories
          : entryPre.catalog.liveCategories;

    if (defaultCats.length === 0 && !(Array.isArray(body.categories) && body.categories.length)) {
      await authenticateAndLoadEntry(preset, {
        forceRefresh: false,
        fetchImpl,
        cacheDir,
        memoryCatalogs
      });
      entryPre = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, preset.username, preset.output);
      defaultCats =
        body.section === "vod"
          ? entryPre.catalog.vodCategories
          : body.section === "series"
            ? entryPre.catalog.seriesCategories
            : entryPre.catalog.liveCategories;
    }

    const { result, entry } = await syncSectionWithCache(preset, {
      section: body.section,
      categories: Array.isArray(body.categories) && body.categories.length ? body.categories : defaultCats,
      fetchImpl,
      cacheDir,
      memoryCatalogs,
      syncLocks
    });

    sendJson(res, 200, {
      ok: true,
      section: result.section,
      count: result.items.length,
      counts: entry.counts,
      ...(result.section === "vod"
        ? {
            trendingMovies: (entry.trendingMovies || []).map((m) => sanitizeMediaItem(m, preset, preset.output)),
            latestMovies: entry.latestMovies.map((m) => sanitizeMediaItem(m, preset, preset.output))
          }
        : {}),
      ...(result.section === "series"
        ? { topSeries: entry.topSeries.map((s) => sanitizeMediaItem(s, preset, preset.output)) }
        : {})
    });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, { error: "Failed to sync catalog section." });
  }
}

async function ensureCatalogSectionsHydrated(preset, body, { fetchImpl, cacheDir, memoryCatalogs, syncLocks }) {
  const baseUrl = canonicalBaseUrl(preset.serverUrl);
  let entry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, preset.username, preset.output);
  const section = body?.section;
  const qLower = typeof body?.q === "string" ? body.q.trim() : "";
  const categoryId = body?.categoryId ? String(body.categoryId) : "ALL";

  let candidateSections = [];
  if (section === "all") {
    if (qLower) candidateSections = ["vod", "series", "live"];
  } else if (section === "vod" || section === "series" || section === "live") {
    if (categoryId === "ALL") {
      candidateSections = [section];
    }
  }

  const needsCategoryMeta =
    !entry.catalog.vodCategories.length &&
    !entry.catalog.seriesCategories.length &&
    !entry.catalog.liveCategories.length &&
    (candidateSections.length > 0 || (categoryId !== "ALL" && (section === "vod" || section === "series" || section === "live")));

  if (needsCategoryMeta) {
    await authenticateAndLoadEntry(preset, {
      forceRefresh: false,
      fetchImpl,
      cacheDir,
      memoryCatalogs
    });
    entry = await getOrLoadMemoryEntry(cacheDir, memoryCatalogs, baseUrl, preset.username, preset.output);
  }

  const missingSections = candidateSections.filter((sec) => {
    if (sec === "vod") return entry.catalog.movies.length === 0;
    if (sec === "series") return entry.catalog.series.length === 0;
    if (sec === "live") return entry.catalog.liveChannels.length === 0;
    return false;
  });

  if (missingSections.length > 0) {
    await Promise.all(
      missingSections.map((sec) => {
        const categories =
          sec === "vod"
            ? entry.catalog.vodCategories
            : sec === "series"
              ? entry.catalog.seriesCategories
              : entry.catalog.liveCategories;
        return syncSectionWithCache(preset, {
          section: sec,
          categories,
          fetchImpl,
          cacheDir,
          memoryCatalogs,
          syncLocks
        });
      })
    );
  }
}

async function handleCatalogBrowse(req, res, { fetchImpl, configPath, cacheDir, memoryCatalogs, syncLocks, env }) {
  const preset = await readXtreamPresetFile(configPath, env);
  if (!preset) {
    sendJson(res, 503, { error: "Catalog source is not configured on the server." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    if (env?.VERCEL || body.autoHydrate || body.section === "all" || !body.categoryId || body.categoryId === "ALL") {
      await ensureCatalogSectionsHydrated(preset, body, {
        fetchImpl,
        cacheDir,
        memoryCatalogs,
        syncLocks
      });
    }
    const result = await browseEntryCatalog(preset, body, { fetchImpl, cacheDir, memoryCatalogs });
    if (body.section === "all") {
      sendJson(res, 200, {
        ...result,
        movies: result.movies.map((m) => sanitizeMediaItem(m, preset, preset.output)),
        series: result.series.map((s) => sanitizeMediaItem(s, preset, preset.output)),
        liveChannels: result.liveChannels.map((c) => sanitizeMediaItem(c, preset, preset.output))
      });
      return;
    }

    sendJson(res, 200, {
      ...result,
      items: result.items.map((x) => sanitizeMediaItem(x, preset, preset.output))
    });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, { error: "Failed to load catalog items." });
  }
}

async function handleCatalogDetails(req, res, { fetchImpl, configPath, env }) {
  const preset = await readXtreamPresetFile(configPath, env);
  if (!preset) {
    sendJson(res, 503, { error: "Catalog source is not configured on the server." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    if (body.mediaType === "series") {
      const info = await fetchXtreamSeriesInfo({ ...preset, seriesId: body.id }, { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS });
      const sanitizedEpisodes = {};
      for (const [seasonNum, list] of Object.entries(info.episodesBySeason || {})) {
        sanitizedEpisodes[seasonNum] = list.map((ep) => ({
          ...ep,
          still: sanitizeImageUrl(ep.still, preset),
          url: `/api/play/series/${encodeURIComponent(String(ep.id))}.${String(ep.ext || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4"}`
        }));
      }
      sendJson(res, 200, {
        ...info,
        poster: sanitizeImageUrl(info.poster, preset),
        backdrop: sanitizeImageUrl(info.backdrop, preset),
        episodesBySeason: sanitizedEpisodes
      });
      return;
    }

    const info = await fetchXtreamVodInfo({ ...preset, vodId: body.id }, { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS });
    const ext = String(info.ext || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4";
    sendJson(res, 200, {
      ...info,
      poster: sanitizeImageUrl(info.poster, preset),
      backdrop: sanitizeImageUrl(info.backdrop, preset),
      url: `/api/play/movie/${encodeURIComponent(String(info.vodId || body.id))}.${ext}`
    });
  } catch (err) {
    sendJson(res, err?.statusCode || 502, { error: "Failed to load details." });
  }
}

async function handleXtreamLogin(req, res, fetchImpl, configPath, cacheDir, memoryCatalogs, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const result = await fetchFullXtreamCatalog(creds, {
      fetchImpl,
      readTextWithLimit,
      maxBytes: MAX_XTREAM_BYTES,
      timeoutMs: XTREAM_TIMEOUT_MS
    });

    if (memoryCatalogs && result.catalog) {
      const baseUrl = result.baseUrl || canonicalBaseUrl(creds.serverUrl);
      const output = result.output || creds.output;
      const key = getCacheKey(baseUrl, creds.username, output);
      const entry = createMemoryEntry(baseUrl, output);
      entry.accountInfo = result.accountInfo || null;
      entry.catalog = { ...createEmptyCatalog(), ...result.catalog };
      refreshEntryDerived(entry);
      memoryCatalogs.set(key, entry);

      await Promise.all([
        writeSectionCacheFile(cacheDir, key, "meta", {
          updatedAt: entry.updatedAt,
          baseUrl,
          output,
          accountInfo: entry.accountInfo,
          vodCategories: entry.catalog.vodCategories,
          seriesCategories: entry.catalog.seriesCategories,
          liveCategories: entry.catalog.liveCategories
        }),
        writeSectionCacheFile(cacheDir, key, "vod", { updatedAt: entry.updatedAt, items: entry.catalog.movies }),
        writeSectionCacheFile(cacheDir, key, "series", { updatedAt: entry.updatedAt, items: entry.catalog.series }),
        writeSectionCacheFile(cacheDir, key, "live", { updatedAt: entry.updatedAt, items: entry.catalog.liveChannels })
      ]);

      if (body.summaryOnly) {
        sendJson(res, 200, {
          ok: true,
          baseUrl,
          output,
          accountInfo: result.accountInfo,
          categories: {
            liveCategories: entry.catalog.liveCategories,
            vodCategories: entry.catalog.vodCategories,
            seriesCategories: entry.catalog.seriesCategories
          },
          counts: entry.counts,
          homePreview: {
            trendingMovies: entry.trendingMovies || [],
            latestMovies: entry.latestMovies,
            topSeries: entry.topSeries
          }
        });
        return;
      }
    }

    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to log in to Xtream Codes server."
    });
  }
}

async function handleXtreamVodInfo(req, res, fetchImpl, configPath, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const info = await fetchXtreamVodInfo(
      { ...creds, vodId: body.vodId },
      { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS }
    );
    sendJson(res, 200, info);
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to fetch movie details."
    });
  }
}

async function handleXtreamSeriesInfo(req, res, fetchImpl, configPath, env = process.env) {
  let body;
  try {
    body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const creds = await resolveXtreamCredentials(body, configPath, env);
    const info = await fetchXtreamSeriesInfo(
      { ...creds, seriesId: body.seriesId },
      { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS }
    );
    sendJson(res, 200, info);
  } catch (err) {
    sendJson(res, err?.statusCode || 502, {
      error: err?.message || "Failed to fetch series details."
    });
  }
}

/**
 * Create the IPTV Smart Player HTTP server.
 * Accepts optional custom dependencies for isolated testing.
 */
export function createRequestHandler({
  fetchImpl = globalThis.fetch,
  xtreamConfigPath = XTREAM_CONFIG_FILE,
  cacheDir = null,
  vlcPathOverride = null,
  spawnImpl = spawn,
  env = process.env
} = {}) {
  const effectiveCacheDir =
    cacheDir ||
    (env?.NETFILLA_CACHE_DIR
      ? path.resolve(env.NETFILLA_CACHE_DIR)
      : env?.VERCEL
        ? path.join(os.tmpdir(), "netfilla-cache")
        : CACHE_DIR);
  const publicBackendOnly =
    env?.PUBLIC_BACKEND_ONLY === "1" ||
    (env?.PUBLIC_BACKEND_ONLY !== "0" &&
      Boolean(env?.VERCEL || env?.RENDER || env?.RAILWAY_ENVIRONMENT || env?.FLY_APP_NAME));
  const maxProxyRangeBytes = env?.VERCEL ? 2 * 1024 * 1024 : 0;
  const memoryCatalogs = new Map();
  const syncLocks = new Map();

  return async function requestHandler(req, res) {
    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = requestUrl.pathname;

    if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Range"
      });
      res.end();
      return;
    }

    if (pathname === "/api/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        name: "iptv-smart-player-web",
        version: "0.5.0",
        features: [
          "fetch-m3u",
          "fetch-xtream",
          "xtream-vod-series",
          "xtream-progressive-cache",
          "xtream-paginated-browse",
          "backend-catalog",
          "open-vlc",
          "proxy"
        ]
      });
      return;
    }

    if (pathname === "/api/capabilities" && req.method === "GET") {
      const vlcPath = await findVlcExecutable(vlcPathOverride);
      sendJson(res, 200, {
        vlcAvailable: Boolean(vlcPath),
        platform: process.platform
      });
      return;
    }

    if (pathname === "/api/open-vlc" && req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
        return;
      }
      let targetUrl = body.url;
      if (typeof targetUrl === "string" && targetUrl.startsWith("/api/play/")) {
        const preset = await readXtreamPresetFile(xtreamConfigPath, env);
        targetUrl = resolvePlayPathToUpstreamUrl(targetUrl, preset);
        if (!targetUrl) {
          sendJson(res, 400, { error: "Invalid playback path or backend not configured." });
          return;
        }
      }
      const check = validateStreamUrl(targetUrl);
      if (!check.ok) {
        sendJson(res, 400, { error: check.error });
        return;
      }
      const vlcPath = await findVlcExecutable(vlcPathOverride);
      if (!vlcPath) {
        sendJson(res, 404, { error: "VLC media player was not found on this PC." });
        return;
      }
      const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : "NetFilla";
      const child = spawnImpl(vlcPath, [`--meta-title=${title}`, check.url], {
        shell: false,
        detached: true,
        stdio: "ignore"
      });
      if (typeof child.unref === "function") child.unref();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/catalog/bootstrap" && req.method === "GET") {
      await handleCatalogBootstrap(req, res, requestUrl, {
        fetchImpl,
        configPath: xtreamConfigPath,
        cacheDir: effectiveCacheDir,
        memoryCatalogs,
        vlcPathOverride,
        env
      });
      return;
    }

    if (pathname === "/api/catalog/sync" && req.method === "POST") {
      await handleCatalogSync(req, res, {
        fetchImpl,
        configPath: xtreamConfigPath,
        cacheDir: effectiveCacheDir,
        memoryCatalogs,
        syncLocks,
        env
      });
      return;
    }

    if (pathname === "/api/catalog/browse" && req.method === "POST") {
      await handleCatalogBrowse(req, res, {
        fetchImpl,
        configPath: xtreamConfigPath,
        cacheDir: effectiveCacheDir,
        memoryCatalogs,
        syncLocks,
        env
      });
      return;
    }

    if (pathname === "/api/catalog/details" && req.method === "POST") {
      await handleCatalogDetails(req, res, {
        fetchImpl,
        configPath: xtreamConfigPath,
        env
      });
      return;
    }

    if (pathname.startsWith("/api/play/seg/") && (req.method === "GET" || req.method === "HEAD")) {
      const preset = await readXtreamPresetFile(xtreamConfigPath, env);
      const tokenKey = resolveMediaTokenKey(preset, env);
      const segPart = pathname.slice("/api/play/seg/".length);
      const token = segPart.split(".")[0];
      const upstreamSeg = decryptMediaToken(token, tokenKey);
      if (!upstreamSeg) {
        sendJson(res, 404, { error: "Stream segment not found or expired." });
        return;
      }
      await pipeUpstreamMedia(req, res, upstreamSeg, fetchImpl, {
        exposeFinalUrl: false,
        rewriteHlsForPlay: true,
        tokenKey,
        clampRangeBytes: maxProxyRangeBytes,
        forceRangeIfMissing: false,
        isVercel: Boolean(env?.VERCEL)
      });
      return;
    }

    if (pathname.startsWith("/api/play/") && (req.method === "GET" || req.method === "HEAD")) {
      const preset = await readXtreamPresetFile(xtreamConfigPath, env);
      if (!preset) {
        sendJson(res, 503, { error: "Catalog source is not configured on the server." });
        return;
      }
      const upstreamUrl = resolvePlayPathToUpstreamUrl(pathname, preset);
      if (!upstreamUrl) {
        sendJson(res, 400, { error: "Invalid media playback path." });
        return;
      }
      const tokenKey = resolveMediaTokenKey(preset, env);
      const compatMime = requestUrl.searchParams.get("compat") === "webm" ? "webm" : "";
      const isDirectVodOrEpisode =
        (pathname.startsWith("/api/play/movie/") || pathname.startsWith("/api/play/series/")) &&
        !pathname.toLowerCase().endsWith(".m3u8");
      await pipeUpstreamMedia(req, res, upstreamUrl, fetchImpl, {
        exposeFinalUrl: false,
        rewriteHlsForPlay: true,
        tokenKey,
        clampRangeBytes: maxProxyRangeBytes,
        forceRangeIfMissing: isDirectVodOrEpisode && maxProxyRangeBytes > 0,
        compatMime,
        isVercel: Boolean(env?.VERCEL)
      });
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/preset" && req.method === "GET") {
      const preset = await readXtreamPresetFile(xtreamConfigPath, env);
      sendJson(res, 200, preset
        ? {
            hasPreset: true,
            profileName: preset.profileName,
            serverUrl: preset.serverUrl,
            username: preset.username,
            output: preset.output
          }
        : { hasPreset: false }
      );
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/auth" && req.method === "POST") {
      await handleXtreamAuth(req, res, fetchImpl, xtreamConfigPath, effectiveCacheDir, memoryCatalogs, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/section" && req.method === "POST") {
      await handleXtreamSection(req, res, fetchImpl, xtreamConfigPath, effectiveCacheDir, memoryCatalogs, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/browse" && req.method === "POST") {
      await handleXtreamBrowse(req, res, fetchImpl, xtreamConfigPath, effectiveCacheDir, memoryCatalogs, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/login" && req.method === "POST") {
      await handleXtreamLogin(req, res, fetchImpl, xtreamConfigPath, effectiveCacheDir, memoryCatalogs, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/vod-info" && req.method === "POST") {
      await handleXtreamVodInfo(req, res, fetchImpl, xtreamConfigPath, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/xtream/series-info" && req.method === "POST") {
      await handleXtreamSeriesInfo(req, res, fetchImpl, xtreamConfigPath, env);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/fetch-m3u" && req.method === "POST") {
      await handleFetchM3u(req, res, fetchImpl);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/fetch-xtream" && req.method === "POST") {
      await handleFetchXtream(req, res, fetchImpl);
      return;
    }

    if (!publicBackendOnly && pathname === "/api/proxy" && (req.method === "GET" || req.method === "HEAD")) {
      await handleProxyStream(req, res, requestUrl, fetchImpl);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Unknown API endpoint" });
      return;
    }

    if (pathname === "/lib/m3u-parser.js" && req.method === "GET") {
      await serveStaticFile(res, PARSER_FILE, "application/javascript; charset=utf-8");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const decodedPath = (() => {
      try {
        return decodeURIComponent(pathname);
      } catch {
        return null;
      }
    })();
    if (decodedPath === null) {
      sendJson(res, 400, { error: "Malformed path" });
      return;
    }

    const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const resolved = path.resolve(PUBLIC_DIR, relativePath);
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    await serveStaticFile(res, resolved);
  };
}

export function createAppServer(options = {}) {
  const server = http.createServer(createRequestHandler(options));
  server.requestTimeout = 600000;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
  const host =
    process.env.HOST ||
    (process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME ? "0.0.0.0" : "127.0.0.1");
  const server = createAppServer();
  server.on("error", (err) => {
    console.error(`Failed to start server on http://${host}:${port}: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const url = `http://${host}:${actualPort}`;
    console.log(`IPTV Smart Player Web running at ${url}`);
    if (process.env.OPEN_BROWSER === "1" && process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore"
      });
      child.unref();
    }
  });
}
