import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAppServer } from "./server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "127.0.0.1";
const REQUIRED_FEATURE = "xtream-progressive-cache";

export function getDefaultBrowserCandidates(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const pf = env.ProgramFiles || "C:\\Program Files";
    const localAppData = env.LOCALAPPDATA || "";
    const candidates = [
      { kind: "edge", path: path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") },
      { kind: "edge", path: path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe") },
      ...(localAppData
        ? [{ kind: "edge", path: path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") }]
        : []),
      { kind: "chrome", path: path.join(pf, "Google", "Chrome", "Application", "chrome.exe") },
      { kind: "chrome", path: path.join(pf86, "Google", "Chrome", "Application", "chrome.exe") },
      ...(localAppData
        ? [{ kind: "chrome", path: path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe") }]
        : [])
    ];
    return candidates;
  }

  if (platform === "darwin") {
    return [
      { kind: "edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { kind: "chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }
    ];
  }

  return [
    { kind: "edge", path: "/usr/bin/microsoft-edge" },
    { kind: "chrome", path: "/usr/bin/google-chrome" },
    { kind: "chromium", path: "/usr/bin/chromium" },
    { kind: "chromium", path: "/usr/bin/chromium-browser" }
  ];
}

export function findDesktopBrowser(options = {}) {
  const {
    browserPathOverride = process.env.NETFILLA_BROWSER_PATH || "",
    env = process.env,
    platform = process.platform,
    existsSyncImpl = fs.existsSync,
    candidates = getDefaultBrowserCandidates(env, platform)
  } = options;

  const trimmedOverride = String(browserPathOverride || "").trim();
  if (trimmedOverride && existsSyncImpl(trimmedOverride)) {
    const lower = trimmedOverride.toLowerCase();
    const kind = lower.includes("edge") ? "edge" : lower.includes("chrome") ? "chrome" : "chromium";
    return { kind, path: trimmedOverride };
  }

  for (const candidate of candidates) {
    if (candidate?.path && existsSyncImpl(candidate.path)) {
      return { kind: candidate.kind || "chromium", path: candidate.path };
    }
  }

  return null;
}

export function buildDesktopAppArgs(url, profileDir) {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    "--window-size=1280,820",
    "--class=NetFillaIPTV",
    "--no-first-run",
    "--no-default-browser-check"
  ];
}

export async function probeAppHealth(url, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    const res = await fetchImpl(`${url}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      return { status: "occupied" };
    }
    const data = await res.json();
    if (data?.name !== "iptv-smart-player-web") {
      return { status: "occupied", data };
    }
    const features = Array.isArray(data.features) ? data.features : [];
    if (!features.includes(REQUIRED_FEATURE)) {
      return { status: "stale", data };
    }
    return { status: "ready", data };
  } catch {
    return { status: "down" };
  }
}

function listenOnPort(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(server.address());
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

export async function ensureDesktopServer(options = {}) {
  const {
    host = DEFAULT_HOST,
    preferredPort = Number(process.env.PORT || DEFAULT_PORT),
    fetchImpl = fetch,
    serverOptions = {}
  } = options;

  const preferredUrl = `http://${host}:${preferredPort}`;
  const health = await probeAppHealth(preferredUrl, { fetchImpl });
  if (health.status === "ready") {
    return { url: preferredUrl, ownedServer: null, reused: true };
  }

  const server = createAppServer(serverOptions);
  const tryPreferred = health.status === "down";
  let address;
  try {
    address = await listenOnPort(server, tryPreferred ? preferredPort : 0, host);
  } catch (err) {
    if (tryPreferred && err?.code === "EADDRINUSE") {
      address = await listenOnPort(server, 0, host);
    } else {
      throw err;
    }
  }

  return {
    url: `http://${host}:${address.port}`,
    ownedServer: server,
    reused: false
  };
}

export async function launchDesktopApp(options = {}) {
  const {
    host = DEFAULT_HOST,
    preferredPort = Number(process.env.PORT || DEFAULT_PORT),
    profileDir = path.join(__dirname, ".app-profile"),
    spawnImpl = spawn,
    fetchImpl = fetch,
    serverOptions = {},
    browserOptions = {}
  } = options;

  const { url, ownedServer, reused } = await ensureDesktopServer({
    host,
    preferredPort,
    fetchImpl,
    serverOptions
  });

  fs.mkdirSync(profileDir, { recursive: true });
  const browser = findDesktopBrowser(browserOptions);

  const shutdownOwnedServer = () =>
    new Promise((resolve) => {
      if (!ownedServer) {
        resolve();
        return;
      }
      ownedServer.close(() => resolve());
    });

  if (!browser) {
    console.log(`NetFilla IPTV listening on ${url}${reused ? " (reused)" : ""}`);
    if (process.platform === "win32") {
      spawnImpl("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    }
    return { url, browser: null, ownedServer, reused };
  }

  const args = buildDesktopAppArgs(url, profileDir);
  const child = spawnImpl(browser.path, args, {
    stdio: "ignore",
    detached: false,
    windowsHide: false
  });

  if (!ownedServer) {
    return { url, browser, ownedServer: null, reused, child };
  }

  const onSignal = () => {
    shutdownOwnedServer().finally(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  await new Promise((resolve) => {
    child.once("exit", async () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await shutdownOwnedServer();
      resolve();
    });
    child.once("error", async (err) => {
      console.error(`Failed to launch desktop browser (${browser.path}):`, err.message);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await shutdownOwnedServer();
      resolve();
    });
  });

  return { url, browser, ownedServer, reused };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  launchDesktopApp().catch((err) => {
    console.error("Failed to launch NetFilla IPTV desktop app:", err);
    process.exitCode = 1;
  });
}
