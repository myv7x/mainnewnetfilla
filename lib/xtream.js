import { validateStreamUrl } from "./url-validator.js";
import { parseM3U } from "./m3u-parser.js";

/**
 * Normalize a user-supplied Xtream server/domain string into an http/https origin base URL.
 * Prepends http:// when the user enters a bare domain or host:port.
 */
export function normalizeXtreamServerUrl(rawServer) {
  if (typeof rawServer !== "string") {
    return { ok: false, error: "Domain / server URL must be a string." };
  }
  const trimmed = rawServer.trim();
  if (!trimmed) {
    return { ok: false, error: "Domain / server URL is required." };
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  const check = validateStreamUrl(withScheme);
  if (!check.ok) {
    return check;
  }
  const parsed = new URL(check.url);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return {
    ok: true,
    baseUrl: `${parsed.origin}${cleanPath}`
  };
}

function cleanExt(rawExt, fallback = "mp4") {
  const cleaned = String(rawExt || fallback).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return cleaned || fallback;
}

function cleanImage(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

function firstBackdrop(raw) {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const img = cleanImage(item);
      if (img) return img;
    }
    return "";
  }
  return cleanImage(raw);
}

/**
 * Build normalized channel records from Xtream player_api.php category and stream JSON arrays.
 */
export function buildXtreamChannelsFromApi({
  baseUrl,
  username,
  password,
  output = "m3u8",
  liveCategories = [],
  liveStreams = [],
  vodCategories = [],
  vodStreams = []
}) {
  const safeOutput = output === "ts" ? "ts" : "m3u8";
  const userEnc = encodeURIComponent(username);
  const passEnc = encodeURIComponent(password);

  const liveCatMap = new Map();
  if (Array.isArray(liveCategories)) {
    for (const cat of liveCategories) {
      if (cat && cat.category_id !== undefined) {
        liveCatMap.set(String(cat.category_id), String(cat.category_name || "Live TV"));
      }
    }
  }

  const vodCatMap = new Map();
  if (Array.isArray(vodCategories)) {
    for (const cat of vodCategories) {
      if (cat && cat.category_id !== undefined) {
        vodCatMap.set(String(cat.category_id), String(cat.category_name || "Movies"));
      }
    }
  }

  const channels = [];
  const categoryCounts = new Map();

  const pushChannel = (channel) => {
    categoryCounts.set(channel.group, (categoryCounts.get(channel.group) || 0) + 1);
    channels.push(channel);
  };

  if (Array.isArray(liveStreams)) {
    for (const stream of liveStreams) {
      if (!stream || stream.stream_id === undefined) {
        continue;
      }
      const id = String(stream.stream_id);
      const name = String(stream.name || `Channel ${id}`).trim();
      const group = liveCatMap.get(String(stream.category_id)) || "Live TV";
      pushChannel({
        id: `xt_live_${id}`,
        name,
        url: `${baseUrl}/live/${userEnc}/${passEnc}/${encodeURIComponent(id)}.${safeOutput}`,
        logo: cleanImage(stream.stream_icon),
        group,
        tvgId: typeof stream.epg_channel_id === "string" ? stream.epg_channel_id : "",
        tvgName: name,
        duration: -1
      });
    }
  }

  if (Array.isArray(vodStreams)) {
    for (const vod of vodStreams) {
      if (!vod || vod.stream_id === undefined) {
        continue;
      }
      const id = String(vod.stream_id);
      const ext = cleanExt(vod.container_extension, "mp4");
      const name = String(vod.name || `Movie ${id}`).trim();
      const group = vodCatMap.get(String(vod.category_id)) || "Movies";
      pushChannel({
        id: `xt_vod_${id}`,
        name,
        url: `${baseUrl}/movie/${userEnc}/${passEnc}/${encodeURIComponent(id)}.${ext}`,
        logo: cleanImage(vod.stream_icon),
        group,
        tvgId: "",
        tvgName: name,
        duration: -1
      });
    }
  }

  const categories = Array.from(categoryCounts.entries()).map(([name, count]) => ({
    name,
    count
  }));

  return {
    isHlsStreamPlaylist: false,
    epgUrl: `${baseUrl}/xmltv.php?username=${userEnc}&password=${passEnc}`,
    channels,
    categories
  };
}

/**
 * Normalize full Xtream catalog sections (Live TV, Movies/VOD, Web Series) from player_api.php arrays.
 */
export function buildFullXtreamCatalog({
  baseUrl,
  username,
  password,
  output = "m3u8",
  liveCategories = [],
  liveStreams = [],
  vodCategories = [],
  vodStreams = [],
  seriesCategories = [],
  seriesList = []
}) {
  const safeOutput = output === "ts" ? "ts" : "m3u8";
  const userEnc = encodeURIComponent(username);
  const passEnc = encodeURIComponent(password);

  const normalizeCats = (list, fallbackName) => {
    const map = new Map();
    const out = [];
    if (Array.isArray(list)) {
      for (const cat of list) {
        if (!cat || cat.category_id === undefined) continue;
        const id = String(cat.category_id);
        const name = String(cat.category_name || fallbackName).trim() || fallbackName;
        if (!map.has(id)) {
          map.set(id, name);
          out.push({ id, name });
        }
      }
    }
    return { map, list: out };
  };

  const liveCats = normalizeCats(liveCategories, "Live TV");
  const vodCats = normalizeCats(vodCategories, "Movies");
  const serCats = normalizeCats(seriesCategories, "Series");

  const liveChannels = [];
  if (Array.isArray(liveStreams)) {
    for (const s of liveStreams) {
      if (!s || s.stream_id === undefined) continue;
      const id = String(s.stream_id);
      const catId = String(s.category_id ?? "");
      const name = String(s.name || `Channel ${id}`).trim();
      liveChannels.push({
        id,
        name,
        categoryId: catId,
        categoryName: liveCats.map.get(catId) || "Live TV",
        logo: cleanImage(s.stream_icon),
        url: `${baseUrl}/live/${userEnc}/${passEnc}/${encodeURIComponent(id)}.${safeOutput}`,
        tvgId: typeof s.epg_channel_id === "string" ? s.epg_channel_id : "",
        mediaType: "live"
      });
    }
  }

  const movies = [];
  if (Array.isArray(vodStreams)) {
    for (const m of vodStreams) {
      if (!m || m.stream_id === undefined) continue;
      const id = String(m.stream_id);
      const catId = String(m.category_id ?? "");
      const ext = cleanExt(m.container_extension, "mp4");
      const name = String(m.name || `Movie ${id}`).trim();
      movies.push({
        id,
        name,
        categoryId: catId,
        categoryName: vodCats.map.get(catId) || "Movies",
        poster: cleanImage(m.stream_icon),
        rating: m.rating ? String(m.rating) : (m.rating_5based ? String(m.rating_5based) : ""),
        added: Number(m.added || 0) || 0,
        ext,
        url: `${baseUrl}/movie/${userEnc}/${passEnc}/${encodeURIComponent(id)}.${ext}`,
        mediaType: "movie"
      });
    }
  }

  const series = [];
  if (Array.isArray(seriesList)) {
    for (const show of seriesList) {
      if (!show || show.series_id === undefined) continue;
      const id = String(show.series_id);
      const catId = String(show.category_id ?? "");
      const name = String(show.name || `Series ${id}`).trim();
      series.push({
        id,
        name,
        categoryId: catId,
        categoryName: serCats.map.get(catId) || "Web Series",
        poster: cleanImage(show.cover),
        backdrop: firstBackdrop(show.backdrop_path) || cleanImage(show.cover),
        plot: typeof show.plot === "string" ? show.plot.trim() : "",
        cast: typeof show.cast === "string" ? show.cast.trim() : "",
        genre: typeof show.genre === "string" ? show.genre.trim() : "",
        releaseDate: typeof show.releaseDate === "string" ? show.releaseDate.trim() : "",
        rating: show.rating ? String(show.rating) : (show.rating_5based ? String(show.rating_5based) : ""),
        lastModified: Number(show.last_modified || 0) || 0,
        mediaType: "series"
      });
    }
  }

  return {
    liveCategories: liveCats.list,
    liveChannels,
    vodCategories: vodCats.list,
    movies,
    seriesCategories: serCats.list,
    series
  };
}

function classifyM3uIntoCatalog(parsed) {
  const liveChannels = [];
  const movies = [];
  const liveCatSet = new Set();
  const vodCatSet = new Set();

  for (const ch of parsed.channels || []) {
    const lowerUrl = (ch.url || "").toLowerCase();
    const isMovie = lowerUrl.includes("/movie/") || /\.(mp4|mkv|avi|mov|wmv)(\?|$)/i.test(lowerUrl);
    const group = ch.group || (isMovie ? "Movies" : "Live TV");
    if (isMovie) {
      vodCatSet.add(group);
      movies.push({
        id: ch.id,
        name: ch.name,
        categoryId: group,
        categoryName: group,
        poster: cleanImage(ch.logo),
        rating: "",
        added: 0,
        ext: "mp4",
        url: ch.url,
        mediaType: "movie"
      });
    } else {
      liveCatSet.add(group);
      liveChannels.push({
        id: ch.id,
        name: ch.name,
        categoryId: group,
        categoryName: group,
        logo: cleanImage(ch.logo),
        url: ch.url,
        tvgId: ch.tvgId || "",
        mediaType: "live"
      });
    }
  }

  return {
    liveCategories: Array.from(liveCatSet).map((name) => ({ id: name, name })),
    liveChannels,
    vodCategories: Array.from(vodCatSet).map((name) => ({ id: name, name })),
    movies,
    seriesCategories: [],
    series: []
  };
}

const DEFAULT_MAX_XTREAM_BYTES = 128 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 25000;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;

/**
 * Fetch a remote response using separate connect and per-chunk idle timeouts
 * so large Xtream movie/series JSON catalogs do not abort mid-download.
 */
export async function fetchTextWithIdleTimeout(
  url,
  {
    fetchImpl = globalThis.fetch,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_XTREAM_BYTES,
    accept = "application/json, text/plain, */*"
  } = {}
) {
  const controller = new AbortController();
  let connectTimer = setTimeout(
    () => controller.abort(Object.assign(new Error("Connect timeout"), { name: "TimeoutError" })),
    connectTimeoutMs
  );
  let idleTimer = null;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => controller.abort(Object.assign(new Error("Stream download idle timeout"), { name: "TimeoutError" })),
      idleTimeoutMs
    );
  };

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": "IPTV-Smart-Player-Web/0.3",
        Accept: accept
      },
      redirect: "follow",
      signal: controller.signal
    });
    clearTimeout(connectTimer);
    connectTimer = null;

    if (!res.ok) {
      return { ok: false, status: res.status, statusText: res.statusText || "", text: "" };
    }

    if (!res.body) {
      return { ok: true, status: res.status, statusText: res.statusText || "", text: "" };
    }

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      resetIdleTimer();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw Object.assign(new Error(`Response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`), {
            statusCode: 413
          });
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      reader.releaseLock();
    }

    return {
      ok: true,
      status: res.status,
      statusText: res.statusText || "",
      text: Buffer.concat(chunks).toString("utf8")
    };
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

async function fetchJsonOptional(url, fetchImpl, timeoutMs, _readTextWithLimit, maxBytes = DEFAULT_MAX_XTREAM_BYTES) {
  const res = await fetchTextWithIdleTimeout(url, {
    fetchImpl,
    connectTimeoutMs: Math.max(15000, timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS),
    idleTimeoutMs: Math.max(45000, timeoutMs || DEFAULT_IDLE_TIMEOUT_MS),
    maxBytes
  });
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text) };
  } catch {
    return { ok: false, status: res.status, data: null };
  }
}

function assertXtreamInputs({ serverUrl, username, password }) {
  const serverCheck = normalizeXtreamServerUrl(serverUrl);
  if (!serverCheck.ok) {
    throw Object.assign(new Error(serverCheck.error), { statusCode: 400 });
  }
  if (typeof username !== "string" || !username.trim()) {
    throw Object.assign(new Error("Username is required."), { statusCode: 400 });
  }
  if (typeof password !== "string" || !password.trim()) {
    throw Object.assign(new Error("Password is required."), { statusCode: 400 });
  }
  return {
    serverUrl: serverCheck.baseUrl,
    baseUrl: serverCheck.baseUrl,
    username: username.trim(),
    password: password.trim()
  };
}

function normalizeCategoryArray(list, fallbackName) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(list)) {
    for (const cat of list) {
      if (!cat || cat.category_id === undefined) continue;
      const id = String(cat.category_id);
      const name = String(cat.category_name || fallbackName).trim() || fallbackName;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, name });
      }
    }
  }
  return out;
}

/**
 * Fast Step 1: Authenticate Xtream credentials and fetch lightweight category lists only.
 */
export async function authenticateXtreamAndCategories(
  { serverUrl, username, password, output = "m3u8" },
  { fetchImpl = globalThis.fetch, maxBytes = DEFAULT_MAX_XTREAM_BYTES, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}
) {
  const creds = assertXtreamInputs({ serverUrl, username, password });
  const { baseUrl } = creds;
  const user = creds.username;
  const pass = creds.password;
  const safeOutput = output === "ts" ? "ts" : "m3u8";
  const authQs = `username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;

  let accountInfo = null;
  let apiAuthenticated = false;
  let authProbeStatus = 0;

  try {
    const authProbe = await fetchJsonOptional(
      `${baseUrl}/player_api.php?${authQs}`,
      fetchImpl,
      connectTimeoutMs,
      null,
      maxBytes
    );
    authProbeStatus = authProbe.status || 0;
    if (authProbe.ok && authProbe.data && authProbe.data.user_info) {
      const ui = authProbe.data.user_info;
      if (Number(ui.auth) === 0) {
        throw Object.assign(new Error("Invalid Xtream Codes username or password."), { statusCode: 401 });
      }
      apiAuthenticated = true;
      accountInfo = {
        username: ui.username || user,
        status: ui.status || "Active",
        expDate: ui.exp_date || null,
        maxConnections: ui.max_connections || null,
        activeConnections: ui.active_cons || null
      };
    } else if (authProbe.status === 401 || authProbe.status === 403) {
      throw Object.assign(new Error("Invalid Xtream Codes credentials or access denied."), {
        statusCode: authProbe.status
      });
    }
  } catch (err) {
    if (err && (err.statusCode === 401 || err.statusCode === 403)) {
      throw err;
    }
    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      throw Object.assign(new Error("Timed out connecting to Xtream server."), { statusCode: 504 });
    }
    throw Object.assign(new Error(`Failed to reach Xtream server: ${err.message}`), { statusCode: 502 });
  }

  let vodCategories = [];
  let seriesCategories = [];
  let liveCategories = [];

  if (apiAuthenticated || authProbeStatus !== 404) {
    const [vodCatsR, serCatsR, liveCatsR] = await Promise.allSettled([
      fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_vod_categories`, fetchImpl, connectTimeoutMs, null, maxBytes),
      fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_series_categories`, fetchImpl, connectTimeoutMs, null, maxBytes),
      fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_live_categories`, fetchImpl, connectTimeoutMs, null, maxBytes)
    ]);
    const val = (r) => (r.status === "fulfilled" && r.value.ok ? r.value.data : []);
    vodCategories = normalizeCategoryArray(val(vodCatsR), "Movies");
    seriesCategories = normalizeCategoryArray(val(serCatsR), "Web Series");
    liveCategories = normalizeCategoryArray(val(liveCatsR), "Live TV");
  }

  return {
    ok: true,
    baseUrl,
    output: safeOutput,
    apiAuthenticated,
    authProbeStatus,
    accountInfo,
    categories: {
      vodCategories,
      seriesCategories,
      liveCategories
    }
  };
}

/**
 * Fetch and normalize a single Xtream section ("vod" | "series" | "live"), optionally for one categoryId.
 */
export async function fetchXtreamSection(
  { serverUrl, username, password, output = "m3u8", section, categories = [], categoryId = null },
  {
    fetchImpl = globalThis.fetch,
    maxBytes = DEFAULT_MAX_XTREAM_BYTES,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
  } = {}
) {
  const creds = assertXtreamInputs({ serverUrl, username, password });
  const { baseUrl } = creds;
  const user = creds.username;
  const pass = creds.password;
  const safeOutput = output === "ts" ? "ts" : "m3u8";
  const authQs = `username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
  const catSuffix = categoryId && categoryId !== "ALL" ? `&category_id=${encodeURIComponent(String(categoryId))}` : "";

  let action = "";
  if (section === "vod") action = "get_vod_streams";
  else if (section === "series") action = "get_series";
  else if (section === "live") action = "get_live_streams";
  else throw Object.assign(new Error("Invalid section. Use 'vod', 'series', or 'live'."), { statusCode: 400 });

  const res = await fetchTextWithIdleTimeout(`${baseUrl}/player_api.php?${authQs}&action=${action}${catSuffix}`, {
    fetchImpl,
    connectTimeoutMs,
    idleTimeoutMs,
    maxBytes
  });

  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error("Invalid Xtream Codes credentials."), { statusCode: res.status });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`Xtream ${action} returned HTTP ${res.status}`), { statusCode: 502 });
  }

  let data = [];
  try {
    data = JSON.parse(res.text);
  } catch {
    data = [];
  }

  const rawCategories = Array.isArray(categories)
    ? categories.map((c) => ({ category_id: c.id ?? c.category_id, category_name: c.name ?? c.category_name }))
    : [];

  if (section === "vod") {
    const built = buildFullXtreamCatalog({
      baseUrl,
      username: user,
      password: pass,
      output: safeOutput,
      vodCategories: rawCategories,
      vodStreams: Array.isArray(data) ? data : []
    });
    return { section, baseUrl, categoryId: categoryId || null, items: built.movies };
  }

  if (section === "series") {
    const built = buildFullXtreamCatalog({
      baseUrl,
      username: user,
      password: pass,
      output: safeOutput,
      seriesCategories: rawCategories,
      seriesList: Array.isArray(data) ? data : []
    });
    return { section, baseUrl, categoryId: categoryId || null, items: built.series };
  }

  const built = buildFullXtreamCatalog({
    baseUrl,
    username: user,
    password: pass,
    output: safeOutput,
    liveCategories: rawCategories,
    liveStreams: Array.isArray(data) ? data : []
  });
  return { section, baseUrl, categoryId: categoryId || null, items: built.liveChannels };
}

/**
 * Authenticate and sequentially load the complete separated Xtream catalog (Live TV, Movies, Web Series).
 */
export async function fetchFullXtreamCatalog(
  { serverUrl, username, password, output = "m3u8" },
  {
    fetchImpl = globalThis.fetch,
    readTextWithLimit,
    maxBytes = DEFAULT_MAX_XTREAM_BYTES,
    timeoutMs = DEFAULT_IDLE_TIMEOUT_MS
  } = {}
) {
  const auth = await authenticateXtreamAndCategories(
    { serverUrl, username, password, output },
    { fetchImpl, maxBytes, connectTimeoutMs: Math.min(timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS) }
  );
  const { baseUrl, apiAuthenticated, authProbeStatus, accountInfo, categories } = auth;
  const safeOutput = auth.output;
  const creds = assertXtreamInputs({ serverUrl, username, password });
  const authQs = `username=${encodeURIComponent(creds.username)}&password=${encodeURIComponent(creds.password)}`;

  let catalog = null;
  if (apiAuthenticated || authProbeStatus !== 404) {
    let movies = [];
    let series = [];
    let liveChannels = [];

    const [vodRes, serRes, liveRes] = await Promise.allSettled([
      fetchXtreamSection(
        {
          serverUrl: baseUrl,
          username: creds.username,
          password: creds.password,
          output: safeOutput,
          section: "vod",
          categories: categories.vodCategories
        },
        { fetchImpl, maxBytes, idleTimeoutMs: timeoutMs }
      ),
      fetchXtreamSection(
        {
          serverUrl: baseUrl,
          username: creds.username,
          password: creds.password,
          output: safeOutput,
          section: "series",
          categories: categories.seriesCategories
        },
        { fetchImpl, maxBytes, idleTimeoutMs: timeoutMs }
      ),
      fetchXtreamSection(
        {
          serverUrl: baseUrl,
          username: creds.username,
          password: creds.password,
          output: safeOutput,
          section: "live",
          categories: categories.liveCategories
        },
        { fetchImpl, maxBytes, idleTimeoutMs: timeoutMs }
      )
    ]);

    movies = vodRes.status === "fulfilled" ? vodRes.value.items : [];
    series = serRes.status === "fulfilled" ? serRes.value.items : [];
    liveChannels = liveRes.status === "fulfilled" ? liveRes.value.items : [];

    if (liveChannels.length + movies.length + series.length > 0) {
      catalog = {
        liveCategories: categories.liveCategories,
        liveChannels,
        vodCategories: categories.vodCategories,
        movies,
        seriesCategories: categories.seriesCategories,
        series
      };
    }
  }

  if (!catalog) {
    const m3uUrl = `${baseUrl}/get.php?${authQs}&type=m3u_plus&output=${safeOutput}`;
    const m3uRes = await fetchTextWithIdleTimeout(m3uUrl, {
      fetchImpl,
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: timeoutMs,
      maxBytes,
      accept: "application/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*"
    }).catch((err) => {
      throw Object.assign(new Error(`Failed to connect to Xtream server: ${err.message}`), { statusCode: 502 });
    });

    if (m3uRes.status === 401 || m3uRes.status === 403) {
      throw Object.assign(new Error("Invalid Xtream Codes username or password."), { statusCode: m3uRes.status });
    }
    if (!m3uRes.ok) {
      throw Object.assign(new Error(`Xtream server returned HTTP ${m3uRes.status}`), { statusCode: 502 });
    }

    const parsed = parseM3U(m3uRes.text);
    const classified = classifyM3uIntoCatalog(parsed);
    if (classified.liveChannels.length + classified.movies.length === 0) {
      const statusNote = accountInfo?.status && accountInfo.status !== "Active" ? ` (account status: ${accountInfo.status})` : "";
      throw Object.assign(new Error(`No channels, movies, or series were returned.${statusNote}`), { statusCode: 502 });
    }
    catalog = classified;
  }

  return {
    ok: true,
    baseUrl,
    output: safeOutput,
    accountInfo,
    catalog
  };
}

/**
 * Fetch detailed metadata for a single Xtream VOD movie via action=get_vod_info.
 */
export async function fetchXtreamVodInfo(
  { serverUrl, username, password, vodId },
  { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}
) {
  const creds = assertXtreamInputs({ serverUrl, username, password });
  if (vodId === undefined || vodId === null || String(vodId).trim() === "") {
    throw Object.assign(new Error("vodId is required."), { statusCode: 400 });
  }
  const { baseUrl } = creds;
  const userEnc = encodeURIComponent(creds.username);
  const passEnc = encodeURIComponent(creds.password);
  const idStr = String(vodId).trim();
  const url = `${baseUrl}/player_api.php?username=${userEnc}&password=${passEnc}&action=get_vod_info&vod_id=${encodeURIComponent(idStr)}`;

  const res = await fetchJsonOptional(url, fetchImpl, timeoutMs);
  if (!res.ok || !res.data) {
    throw Object.assign(new Error("Failed to load movie details from Xtream server."), { statusCode: 502 });
  }

  const info = res.data.info || {};
  const movieData = res.data.movie_data || {};
  const ext = cleanExt(movieData.container_extension, "mp4");
  const streamId = String(movieData.stream_id || idStr);

  return {
    id: streamId,
    name: String(movieData.name || info.name || "").trim(),
    poster: cleanImage(info.movie_image || info.cover_big),
    backdrop: firstBackdrop(info.backdrop_path) || cleanImage(info.movie_image || info.cover_big),
    plot: typeof info.plot === "string" ? info.plot.trim() : (typeof info.description === "string" ? info.description.trim() : ""),
    cast: typeof info.cast === "string" ? info.cast.trim() : (typeof info.actors === "string" ? info.actors.trim() : ""),
    director: typeof info.director === "string" ? info.director.trim() : "",
    genre: typeof info.genre === "string" ? info.genre.trim() : "",
    releaseDate: typeof info.releasedate === "string" ? info.releasedate.trim() : "",
    duration: typeof info.duration === "string" ? info.duration.trim() : "",
    rating: info.rating ? String(info.rating) : "",
    youtubeTrailer: typeof info.youtube_trailer === "string" ? info.youtube_trailer.trim() : "",
    ext,
    url: `${baseUrl}/movie/${userEnc}/${passEnc}/${encodeURIComponent(streamId)}.${ext}`
  };
}

/**
 * Fetch seasons and episodes for a single Xtream Web Series via action=get_series_info.
 */
export async function fetchXtreamSeriesInfo(
  { serverUrl, username, password, seriesId },
  { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}
) {
  const creds = assertXtreamInputs({ serverUrl, username, password });
  if (seriesId === undefined || seriesId === null || String(seriesId).trim() === "") {
    throw Object.assign(new Error("seriesId is required."), { statusCode: 400 });
  }
  const { baseUrl } = creds;
  const userEnc = encodeURIComponent(creds.username);
  const passEnc = encodeURIComponent(creds.password);
  const idStr = String(seriesId).trim();
  const url = `${baseUrl}/player_api.php?username=${userEnc}&password=${passEnc}&action=get_series_info&series_id=${encodeURIComponent(idStr)}`;

  const res = await fetchJsonOptional(url, fetchImpl, timeoutMs);
  if (!res.ok || !res.data) {
    throw Object.assign(new Error("Failed to load series details from Xtream server."), { statusCode: 502 });
  }

  const info = res.data.info || {};
  const rawEpisodes = res.data.episodes && typeof res.data.episodes === "object" ? res.data.episodes : {};
  const seasonMetaMap = new Map();
  if (Array.isArray(res.data.seasons)) {
    for (const s of res.data.seasons) {
      if (s && s.season_number !== undefined) {
        seasonMetaMap.set(String(s.season_number), s);
      }
    }
  }

  const episodesBySeason = {};
  const seasonKeys = Object.keys(rawEpisodes).sort((a, b) => Number(a) - Number(b));
  const seasons = [];

  for (const seasonKey of seasonKeys) {
    const eps = Array.isArray(rawEpisodes[seasonKey]) ? rawEpisodes[seasonKey] : [];
    const normalized = eps
      .filter((ep) => ep && ep.id !== undefined)
      .map((ep) => {
        const epId = String(ep.id);
        const ext = cleanExt(ep.container_extension, "mp4");
        const epInfo = ep.info || {};
        return {
          id: epId,
          episodeNum: Number(ep.episode_num || 0) || 0,
          title: String(ep.title || `Episode ${ep.episode_num || epId}`).trim(),
          plot: typeof epInfo.plot === "string" ? epInfo.plot.trim() : "",
          duration: typeof epInfo.duration === "string" ? epInfo.duration.trim() : "",
          still: cleanImage(epInfo.movie_image),
          ext,
          url: `${baseUrl}/series/${userEnc}/${passEnc}/${encodeURIComponent(epId)}.${ext}`
        };
      })
      .sort((a, b) => a.episodeNum - b.episodeNum);

    if (normalized.length > 0) {
      episodesBySeason[seasonKey] = normalized;
      const meta = seasonMetaMap.get(seasonKey);
      seasons.push({
        seasonNumber: seasonKey,
        name: meta?.name || `Season ${seasonKey}`,
        episodeCount: normalized.length
      });
    }
  }

  return {
    id: idStr,
    name: String(info.name || "").trim(),
    poster: cleanImage(info.cover),
    backdrop: firstBackdrop(info.backdrop_path) || cleanImage(info.cover),
    plot: typeof info.plot === "string" ? info.plot.trim() : "",
    cast: typeof info.cast === "string" ? info.cast.trim() : "",
    director: typeof info.director === "string" ? info.director.trim() : "",
    genre: typeof info.genre === "string" ? info.genre.trim() : "",
    releaseDate: typeof info.releaseDate === "string" ? info.releaseDate.trim() : "",
    rating: info.rating ? String(info.rating) : "",
    youtubeTrailer: typeof info.youtube_trailer === "string" ? info.youtube_trailer.trim() : "",
    seasons,
    episodesBySeason
  };
}

/**
 * Legacy flat M3U / API playlist fetch preserved for /api/fetch-xtream compatibility.
 */
export async function fetchXtreamPlaylist(
  { serverUrl, username, password, output = "m3u8", includeVod = false },
  { fetchImpl = globalThis.fetch, readTextWithLimit, maxBytes = 10 * 1024 * 1024, timeoutMs = 15000 }
) {
  const creds = assertXtreamInputs({ serverUrl, username, password });
  const { baseUrl } = creds;
  const user = creds.username;
  const pass = creds.password;
  const safeOutput = output === "ts" ? "ts" : "m3u8";
  const authQs = `username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;

  let accountInfo = null;
  let apiAuthenticated = false;
  let apiProbeNetworkFailed = false;
  try {
    const authProbe = await fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}`, fetchImpl, timeoutMs);
    if (authProbe.ok && authProbe.data && authProbe.data.user_info) {
      const ui = authProbe.data.user_info;
      if (Number(ui.auth) === 0) {
        throw Object.assign(new Error("Invalid Xtream Codes username or password."), { statusCode: 401 });
      }
      apiAuthenticated = true;
      accountInfo = {
        status: ui.status || "Active",
        expDate: ui.exp_date || null,
        maxConnections: ui.max_connections || null,
        activeConnections: ui.active_cons || null
      };
    }
  } catch (err) {
    if (err && err.statusCode === 401) {
      throw err;
    }
    apiProbeNetworkFailed = true;
  }

  const m3uUrl = `${baseUrl}/get.php?${authQs}&type=m3u_plus&output=${safeOutput}`;
  let m3uError = null;
  let m3uStatus = 502;
  try {
    const upstream = await fetchImpl(m3uUrl, {
      method: "GET",
      headers: {
        "User-Agent": "IPTV-Smart-Player-Web/0.2",
        Accept: "application/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (upstream.ok) {
      const text = await readTextWithLimit(upstream, maxBytes);
      const parsed = parseM3U(text);
      if (parsed.channels.length > 0) {
        return {
          baseUrl,
          output: safeOutput,
          accountInfo,
          parsed
        };
      }
    } else if (upstream.status === 401 || upstream.status === 403) {
      m3uStatus = upstream.status;
      m3uError = "Invalid Xtream Codes credentials or forbidden account.";
    } else if (upstream.status === 404) {
      m3uError = `Xtream get.php returned HTTP ${upstream.status}`;
    } else {
      m3uError = `Upstream returned HTTP ${upstream.status} ${upstream.statusText}`;
    }
  } catch (err) {
    if (err && err.statusCode === 413) {
      throw err;
    }
    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    m3uStatus = isTimeout ? 504 : 502;
    m3uError = isTimeout ? "Xtream Codes request timed out." : err.message;
  }

  const shouldTryApiFallback =
    apiAuthenticated ||
    (!apiProbeNetworkFailed && m3uStatus !== 401 && m3uStatus !== 403 && m3uStatus !== 504 && m3uError);
  if (shouldTryApiFallback) {
    const [liveCatsRes, liveStreamsRes, vodCatsRes, vodStreamsRes] = await Promise.all([
      fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_live_categories`, fetchImpl, timeoutMs).catch(() => ({ ok: false })),
      fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_live_streams`, fetchImpl, timeoutMs).catch(() => ({ ok: false })),
      includeVod
        ? fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_vod_categories`, fetchImpl, timeoutMs).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
      includeVod
        ? fetchJsonOptional(`${baseUrl}/player_api.php?${authQs}&action=get_vod_streams`, fetchImpl, timeoutMs).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false })
    ]);

    if (liveStreamsRes.ok || vodStreamsRes.ok) {
      const parsed = buildXtreamChannelsFromApi({
        baseUrl,
        username: user,
        password: pass,
        output: safeOutput,
        liveCategories: liveCatsRes.data || [],
        liveStreams: liveStreamsRes.data || [],
        vodCategories: vodCatsRes.data || [],
        vodStreams: vodStreamsRes.data || []
      });
      if (parsed.channels.length > 0) {
        return {
          baseUrl,
          output: safeOutput,
          accountInfo,
          parsed
        };
      }
    }
  }

  const statusNote = accountInfo?.status && accountInfo.status !== "Active" ? ` (account status: ${accountInfo.status})` : "";
  throw Object.assign(
    new Error((m3uError || "No channels returned by Xtream Codes server. Check domain, username, and password.") + statusNote),
    { statusCode: m3uStatus }
  );
}
