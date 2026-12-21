import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseM3U } from "../lib/m3u-parser.js";
import { validateStreamUrl } from "../lib/url-validator.js";
import {
  buildFullXtreamCatalog,
  buildXtreamChannelsFromApi,
  fetchTextWithIdleTimeout,
  normalizeXtreamServerUrl
} from "../lib/xtream.js";
import { PassThrough } from "node:stream";
import { createAppServer, createRequestHandler } from "../server.js";
import vercelHandler, { config as vercelConfig } from "../api/index.js";
import { buildDesktopAppArgs, findDesktopBrowser, probeAppHealth } from "../desktop-app.mjs";

test("parseM3U parses attributes, quoted commas, EXTGRP, and bare URLs", () => {
  const sample = `\uFEFF#EXTM3U url-tvg="https://epg.example.com/guide.xml"
#EXTINF:-1 tvg-id="cnn.us" tvg-name="CNN, HD" tvg-logo="https://img.example.com/cnn.png" group-title="World, News",CNN International, Live
#EXTVLCOPT:http-user-agent=CustomAgent
https://stream.example.com/cnn/index.m3u8

#EXTINF:0,Sports Channel
#EXTGRP:Sports
https://stream.example.com/sports.m3u8

https://stream.example.com/direct/movie.mp4
`;

  const res = parseM3U(sample);
  assert.equal(res.epgUrl, "https://epg.example.com/guide.xml");
  assert.equal(res.isHlsStreamPlaylist, false);
  assert.equal(res.channels.length, 3);

  assert.equal(res.channels[0].name, "CNN International, Live");
  assert.equal(res.channels[0].tvgId, "cnn.us");
  assert.equal(res.channels[0].tvgName, "CNN, HD");
  assert.equal(res.channels[0].logo, "https://img.example.com/cnn.png");
  assert.equal(res.channels[0].group, "World, News");
  assert.equal(res.channels[0].url, "https://stream.example.com/cnn/index.m3u8");

  assert.equal(res.channels[1].name, "Sports Channel");
  assert.equal(res.channels[1].group, "Sports");

  assert.equal(res.channels[2].name, "movie.mp4");
  assert.equal(res.channels[2].group, "Uncategorized");
});

test("parseM3U detects HLS media playlists vs channel lists", () => {
  const hlsMedia = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
segment0.ts
`;
  const res = parseM3U(hlsMedia);
  assert.equal(res.isHlsStreamPlaylist, true);
  assert.equal(res.channels.length, 1);
});

test("validateStreamUrl accepts http/https and rejects unsafe schemes", () => {
  assert.equal(validateStreamUrl("https://example.com/list.m3u").ok, true);
  assert.equal(validateStreamUrl("http://192.168.1.10:8080/live.ts").ok, true);

  assert.equal(validateStreamUrl("file:///C:/secret.txt").ok, false);
  assert.equal(validateStreamUrl("javascript:alert(1)").ok, false);
  assert.equal(validateStreamUrl("data:text/plain,hi").ok, false);
  assert.equal(validateStreamUrl("   ").ok, false);
  assert.equal(validateStreamUrl("not-a-url").ok, false);
});

async function withTestServer(fetchImpl, fn, extraOptions = {}) {
  const server = createAppServer({ fetchImpl, ...extraOptions });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test("server serves health, static assets, vendor hls.js, and blocks traversal", async () => {
  await withTestServer(globalThis.fetch, async (baseUrl) => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const healthData = await health.json();
    assert.equal(healthData.ok, true);
    assert.equal(healthData.name, "iptv-smart-player-web");
    assert.equal(healthData.features.includes("xtream-vod-series"), true);
    assert.equal(healthData.features.includes("xtream-progressive-cache"), true);
    assert.equal(healthData.features.includes("xtream-paginated-browse"), true);
    assert.equal(healthData.features.includes("open-vlc"), true);

    const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`, { method: "POST" });
    assert.equal(unknownApi.status, 404);

    const html = await fetch(`${baseUrl}/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get("content-type"), /text\/html/);
    assert.match(await html.text(), /NetFilla/i);

    const hls = await fetch(`${baseUrl}/vendor/hls.min.js`);
    assert.equal(hls.status, 200);
    assert.match(hls.headers.get("content-type"), /javascript/);

    const parser = await fetch(`${baseUrl}/lib/m3u-parser.js`);
    assert.equal(parser.status, 200);

    const traversal = await fetch(`${baseUrl}/..%5cpackage.json`);
    assert.equal(traversal.status, 403);

    const missing = await fetch(`${baseUrl}/does-not-exist.txt`);
    assert.equal(missing.status, 404);
  });
});

test("POST /api/fetch-m3u parses mocked playlist and validates URLs", async () => {
  const mockFetch = async (url) => {
    assert.equal(url, "https://iptv.example.com/channels.m3u");
    return new Response(
      `#EXTM3U\n#EXTINF:-1 group-title="News",Example TV\nhttps://cdn.example.com/live.m3u8\n`,
      {
        status: 200,
        headers: { "content-type": "audio/x-mpegurl" }
      }
    );
  };

  await withTestServer(mockFetch, async (baseUrl) => {
    const bad = await fetch(`${baseUrl}/api/fetch-m3u`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "file:///etc/passwd" })
    });
    assert.equal(bad.status, 400);

    const ok = await fetch(`${baseUrl}/api/fetch-m3u`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://iptv.example.com/channels.m3u" })
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.parsed.channels.length, 1);
    assert.equal(data.parsed.channels[0].name, "Example TV");
    assert.equal(data.parsed.channels[0].group, "News");
  });
});

test("GET /api/proxy streams upstream body, forwards Range, and sets CORS headers", async () => {
  const mockFetch = async (url, init) => {
    assert.equal(url, "https://cdn.example.com/video.mp4");
    assert.equal(init.headers.Range, "bytes=0-3");
    const response = new Response("TEST", {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-3/100"
      }
    });
    Object.defineProperty(response, "url", { value: "https://edge.example.com/video.mp4" });
    return response;
  };

  await withTestServer(mockFetch, async (baseUrl) => {
    const res = await fetch(
      `${baseUrl}/api/proxy?url=${encodeURIComponent("https://cdn.example.com/video.mp4")}`,
      { headers: { Range: "bytes=0-3" } }
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("x-final-url"), "https://edge.example.com/video.mp4");
    assert.equal(res.headers.get("content-range"), "bytes 0-3/100");
    assert.equal(await res.text(), "TEST");

    const invalid = await fetch(`${baseUrl}/api/proxy?url=javascript:alert(1)`);
    assert.equal(invalid.status, 400);
  });
});

test("normalizeXtreamServerUrl normalizes bare hosts and rejects invalid schemes", () => {
  assert.deepEqual(normalizeXtreamServerUrl("tv.example.com:8080/"), {
    ok: true,
    baseUrl: "http://tv.example.com:8080"
  });
  assert.deepEqual(normalizeXtreamServerUrl("https://iptv.example.com/portal/"), {
    ok: true,
    baseUrl: "https://iptv.example.com/portal"
  });
  assert.equal(normalizeXtreamServerUrl("file:///etc/passwd").ok, false);
  assert.equal(normalizeXtreamServerUrl("").ok, false);
});

test("buildXtreamChannelsFromApi maps live and VOD streams into categories", () => {
  const parsed = buildXtreamChannelsFromApi({
    baseUrl: "http://tv.example.com:8080",
    username: "alice",
    password: "s ecret",
    output: "m3u8",
    liveCategories: [{ category_id: "10", category_name: "Sports" }],
    liveStreams: [{ stream_id: 501, name: "Sport One", category_id: "10", stream_icon: "http://img/s.png" }],
    vodCategories: [{ category_id: "20", category_name: "Action" }],
    vodStreams: [{ stream_id: 901, name: "Demo Movie", category_id: "20", container_extension: "mp4" }]
  });
  assert.equal(parsed.channels.length, 2);
  assert.equal(parsed.channels[0].group, "Sports");
  assert.equal(parsed.channels[0].url, "http://tv.example.com:8080/live/alice/s%20ecret/501.m3u8");
  assert.equal(parsed.channels[1].group, "Action");
  assert.equal(parsed.channels[1].url, "http://tv.example.com:8080/movie/alice/s%20ecret/901.mp4");
});

test("POST /api/fetch-xtream validates credentials, handles auth failure, get.php, and player_api fallback", async () => {
  const mockFetch = async (url) => {
    if (url.includes("username=bad")) {
      return new Response(JSON.stringify({ user_info: { auth: 0 } }), { status: 200 });
    }
    if (url.includes("player_api.php") && !url.includes("action=")) {
      return new Response(JSON.stringify({ user_info: { auth: 1, status: "Active" } }), { status: 200 });
    }
    if (url.includes("xtream-m3u.example.com") && url.includes("get.php")) {
      return new Response(
        `#EXTM3U\n#EXTINF:-1 group-title="News",Xtream News\nhttp://xtream-m3u.example.com/live/alice/pass/1.m3u8\n`,
        { status: 200 }
      );
    }
    if (url.includes("xtream-api.example.com") && url.includes("get.php")) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.includes("xtream-api.example.com") && url.includes("action=get_live_categories")) {
      return new Response(JSON.stringify([{ category_id: "1", category_name: "Live HD" }]), { status: 200 });
    }
    if (url.includes("xtream-api.example.com") && url.includes("action=get_live_streams")) {
      return new Response(JSON.stringify([{ stream_id: 77, name: "HD One", category_id: "1" }]), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  await withTestServer(mockFetch, async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/api/fetch-xtream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverUrl: "tv.example.com", username: "", password: "123" })
    });
    assert.equal(missing.status, 400);

    const badAuth = await fetch(`${baseUrl}/api/fetch-xtream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverUrl: "xtream-m3u.example.com", username: "bad", password: "bad" })
    });
    assert.equal(badAuth.status, 401);

    const m3uOk = await fetch(`${baseUrl}/api/fetch-xtream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverUrl: "xtream-m3u.example.com:8080", username: "alice", password: "ok" })
    });
    assert.equal(m3uOk.status, 200);
    const m3uData = await m3uOk.json();
    assert.equal(m3uData.baseUrl, "http://xtream-m3u.example.com:8080");
    assert.equal(m3uData.parsed.channels[0].name, "Xtream News");

    const apiFallbackOk = await fetch(`${baseUrl}/api/fetch-xtream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverUrl: "https://xtream-api.example.com", username: "alice", password: "ok" })
    });
    assert.equal(apiFallbackOk.status, 200);
    const apiData = await apiFallbackOk.json();
    assert.equal(apiData.parsed.channels.length, 1);
    assert.equal(apiData.parsed.channels[0].name, "HD One");
    assert.equal(apiData.parsed.channels[0].url, "https://xtream-api.example.com/live/alice/ok/77.m3u8");
  });
});

test("buildFullXtreamCatalog separates liveChannels, movies, and series cleanly", () => {
  const catalog = buildFullXtreamCatalog({
    baseUrl: "http://panel.example.com:8080",
    username: "user1",
    password: "pw1",
    output: "m3u8",
    liveCategories: [{ category_id: "1", category_name: "News" }],
    liveStreams: [{ stream_id: 11, name: "BBC News", category_id: "1", stream_icon: "https://img/bbc.png" }],
    vodCategories: [{ category_id: "2", category_name: "Action" }],
    vodStreams: [{ stream_id: 22, name: "Action Film", category_id: "2", container_extension: "mkv", rating: "7.8" }],
    seriesCategories: [{ category_id: "3", category_name: "Drama" }],
    seriesList: [{ series_id: 33, name: "Great Show", category_id: "3", cover: "https://img/show.jpg", rating: "8.5" }]
  });

  assert.equal(catalog.liveChannels.length, 1);
  assert.equal(catalog.liveChannels[0].url, "http://panel.example.com:8080/live/user1/pw1/11.m3u8");
  assert.equal(catalog.movies.length, 1);
  assert.equal(catalog.movies[0].url, "http://panel.example.com:8080/movie/user1/pw1/22.mkv");
  assert.equal(catalog.movies[0].categoryName, "Action");
  assert.equal(catalog.series.length, 1);
  assert.equal(catalog.series[0].categoryName, "Drama");
  assert.equal(catalog.series[0].poster, "https://img/show.jpg");
});

test("Xtream login, vod-info, series-info, and preset config endpoints work end-to-end", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "iptv-preset-"));
  const presetPath = path.join(tmpDir, "xtream-config.json");
  await fs.writeFile(
    presetPath,
    JSON.stringify({
      profileName: "Preset Home Profile",
      serverUrl: "http://panel.example.com:8080",
      username: "preset_user",
      password: "preset_password",
      output: "m3u8"
    })
  );

  const mockFetch = async (url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action");
    if (u.searchParams.get("username") === "wrong") {
      return new Response(JSON.stringify({ user_info: { auth: 0 } }), { status: 200 });
    }
    if (!action) {
      return new Response(
        JSON.stringify({ user_info: { auth: 1, username: u.searchParams.get("username"), status: "Active", exp_date: "1900000000" } }),
        { status: 200 }
      );
    }
    if (action === "get_live_categories") return new Response(JSON.stringify([{ category_id: "1", category_name: "Sports" }]), { status: 200 });
    if (action === "get_live_streams") return new Response(JSON.stringify([{ stream_id: 101, name: "Sport Live", category_id: "1" }]), { status: 200 });
    if (action === "get_vod_categories") return new Response(JSON.stringify([{ category_id: "10", category_name: "Sci-Fi" }]), { status: 200 });
    if (action === "get_vod_streams") return new Response(JSON.stringify([{ stream_id: 201, name: "Space Odyssey", category_id: "10", container_extension: "mp4" }]), { status: 200 });
    if (action === "get_series_categories") return new Response(JSON.stringify([{ category_id: "20", category_name: "Thriller" }]), { status: 200 });
    if (action === "get_series") return new Response(JSON.stringify([{ series_id: 301, name: "Dark Signal", category_id: "20" }]), { status: 200 });
    if (action === "get_vod_info") {
      return new Response(
        JSON.stringify({
          info: { plot: "Sci-fi plot", cast: "Actor A", director: "Director B", rating: "8.1" },
          movie_data: { stream_id: 201, name: "Space Odyssey", container_extension: "mp4" }
        }),
        { status: 200 }
      );
    }
    if (action === "get_series_info") {
      return new Response(
        JSON.stringify({
          info: { name: "Dark Signal", plot: "Mystery show", rating: "8.9" },
          seasons: [{ season_number: 1, name: "Season 1" }],
          episodes: {
            "1": [
              { id: "9001", episode_num: 1, title: "Pilot", container_extension: "mp4", info: { plot: "Ep 1 plot", duration: "45m" } },
              { id: "9002", episode_num: 2, title: "Second", container_extension: "mkv", info: { plot: "Ep 2 plot" } }
            ]
          }
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const presetRes = await fetch(`${baseUrl}/api/xtream/preset`);
        assert.equal(presetRes.status, 200);
        const presetJson = await presetRes.json();
        assert.equal(presetJson.hasPreset, true);
        assert.equal(presetJson.profileName, "Preset Home Profile");
        assert.equal(presetJson.username, "preset_user");
        assert.equal(presetJson.password, undefined);

        const badLogin = await fetch(`${baseUrl}/api/xtream/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ serverUrl: "panel.example.com:8080", username: "wrong", password: "x" })
        });
        assert.equal(badLogin.status, 401);

        const loginRes = await fetch(`${baseUrl}/api/xtream/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ usePreset: true })
        });
        assert.equal(loginRes.status, 200);
        const loginData = await loginRes.json();
        assert.equal(loginData.catalog.liveChannels.length, 1);
        assert.equal(loginData.catalog.movies.length, 1);
        assert.equal(loginData.catalog.series.length, 1);
        assert.equal(loginData.catalog.movies[0].name, "Space Odyssey");
        assert.equal(loginData.catalog.series[0].name, "Dark Signal");

        const vodRes = await fetch(`${baseUrl}/api/xtream/vod-info`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ usePreset: true, vodId: "201" })
        });
        assert.equal(vodRes.status, 200);
        const vodData = await vodRes.json();
        assert.equal(vodData.plot, "Sci-fi plot");
        assert.equal(vodData.url, "http://panel.example.com:8080/movie/preset_user/preset_password/201.mp4");

        const seriesRes = await fetch(`${baseUrl}/api/xtream/series-info`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ usePreset: true, seriesId: "301" })
        });
        assert.equal(seriesRes.status, 200);
        const seriesData = await seriesRes.json();
        assert.equal(seriesData.seasons.length, 1);
        assert.equal(seriesData.episodesBySeason["1"].length, 2);
        assert.equal(seriesData.episodesBySeason["1"][1].url, "http://panel.example.com:8080/series/preset_user/preset_password/9002.mkv");
      },
      { xtreamConfigPath: presetPath }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test("fetchTextWithIdleTimeout resets idle timer on incoming chunks and aborts stalled streams", async () => {
  const chunkedFetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        for (const part of ['{"ok":', "true", "}"]) {
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(encoder.encode(part));
        }
        controller.close();
      }
    });
    return new Response(stream, { status: 200 });
  };

  const okRes = await fetchTextWithIdleTimeout("http://panel.example.com/big.json", {
    fetchImpl: chunkedFetch,
    connectTimeoutMs: 200,
    idleTimeoutMs: 90
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.text, '{"ok":true}');

  const stalledFetch = async (_url, { signal }) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("["));
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason || Object.assign(new Error("aborted"), { name: "TimeoutError" })),
          { once: true }
        );
      }
    });
    return new Response(stream, { status: 200 });
  };

  await assert.rejects(
    () =>
      fetchTextWithIdleTimeout("http://panel.example.com/stalled.json", {
        fetchImpl: stalledFetch,
        connectTimeoutMs: 200,
        idleTimeoutMs: 45
      }),
    (err) => err?.name === "TimeoutError"
  );
});

test("POST /api/xtream/auth and /api/xtream/section load progressively, support categoryId, and hit local disk cache", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-cache-test-"));
  const actionHits = new Map();

  const mockFetch = async (url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    const categoryId = u.searchParams.get("category_id") || "";
    const key = categoryId ? `${action}:${categoryId}` : action;
    actionHits.set(key, (actionHits.get(key) || 0) + 1);

    if (action === "auth") {
      return new Response(
        JSON.stringify({
          user_info: { auth: 1, status: "Active", username: "u1" },
          server_info: { url: "panel.example.com", port: "8080" }
        }),
        { status: 200 }
      );
    }
    if (action === "get_vod_categories") {
      return new Response(JSON.stringify([{ category_id: "10", category_name: "Sci-Fi" }]), { status: 200 });
    }
    if (action === "get_series_categories") {
      return new Response(JSON.stringify([{ category_id: "20", category_name: "Drama" }]), { status: 200 });
    }
    if (action === "get_live_categories") {
      return new Response(JSON.stringify([{ category_id: "30", category_name: "Sports" }]), { status: 200 });
    }
    if (action === "get_vod_streams") {
      return new Response(
        JSON.stringify([
          {
            stream_id: 501,
            name: categoryId ? `Filtered VOD ${categoryId}` : "Nova Station",
            category_id: categoryId || "10",
            container_extension: "mp4"
          }
        ]),
        { status: 200 }
      );
    }
    if (action === "get_series") {
      return new Response(
        JSON.stringify([{ series_id: 601, name: "Orbit Nine", category_id: "20" }]),
        { status: 200 }
      );
    }
    if (action === "get_live_streams") {
      return new Response(
        JSON.stringify([{ stream_id: 701, name: "Arena HD", category_id: "30" }]),
        { status: 200 }
      );
    }
    return new Response("[]", { status: 200 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const creds = { serverUrl: "http://panel.example.com:8080", username: "u1", password: "p1", output: "m3u8" };

        const auth1 = await fetch(`${baseUrl}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(creds)
        });
        assert.equal(auth1.status, 200);
        const auth1Data = await auth1.json();
        assert.equal(auth1Data.ok, true);
        assert.equal(auth1Data.cached, false);
        assert.equal(auth1Data.categories.vodCategories[0].name, "Sci-Fi");

        const vodRes = await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "vod", categories: auth1Data.categories.vodCategories })
        });
        assert.equal(vodRes.status, 200);
        const vodData = await vodRes.json();
        assert.equal(vodData.items.length, 1);
        assert.equal(vodData.items[0].name, "Nova Station");

        const vodFilteredRes = await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...creds,
            section: "vod",
            categoryId: "10",
            categories: auth1Data.categories.vodCategories
          })
        });
        assert.equal(vodFilteredRes.status, 200);
        const vodFilteredData = await vodFilteredRes.json();
        assert.equal(vodFilteredData.items[0].name, "Filtered VOD 10");

        const serRes = await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "series", categories: auth1Data.categories.seriesCategories })
        });
        assert.equal(serRes.status, 200);
        assert.equal((await serRes.json()).items[0].name, "Orbit Nine");

        const liveRes = await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "live", categories: auth1Data.categories.liveCategories })
        });
        assert.equal(liveRes.status, 200);
        assert.equal((await liveRes.json()).items[0].name, "Arena HD");

        const hitsBeforeCachedAuth = actionHits.get("get_vod_streams") || 0;
        const auth2 = await fetch(`${baseUrl}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(creds)
        });
        assert.equal(auth2.status, 200);
        const auth2Data = await auth2.json();
        assert.equal(auth2Data.cached, true);
        assert.equal(auth2Data.catalog.movies[0].name, "Nova Station");
        assert.equal(auth2Data.catalog.series[0].name, "Orbit Nine");
        assert.equal(auth2Data.catalog.liveChannels[0].name, "Arena HD");
        assert.equal(actionHits.get("get_vod_streams"), hitsBeforeCachedAuth);

        const auth3 = await fetch(`${baseUrl}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, forceRefresh: true })
        });
        assert.equal(auth3.status, 200);
        assert.equal((await auth3.json()).cached, false);
      },
      { cacheDir: tmpDir }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test("GET /api/capabilities and POST /api/open-vlc launch VLC safely and reject unsafe URLs", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-vlc-test-"));
  const fakeVlc = path.join(tmpDir, "vlc.exe");
  await fs.writeFile(fakeVlc, "dummy");
  const spawns = [];
  const mockSpawn = (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    return { unref() {} };
  };

  try {
    await withTestServer(
      globalThis.fetch,
      async (baseUrl) => {
        const capRes = await fetch(`${baseUrl}/api/capabilities`);
        assert.equal(capRes.status, 200);
        const caps = await capRes.json();
        assert.equal(caps.vlcAvailable, true);

        const openRes = await fetch(`${baseUrl}/api/open-vlc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "http://panel.example.com:8080/movie/u1/p1/501.mkv", title: "Nova Station" })
        });
        assert.equal(openRes.status, 200);
        assert.equal((await openRes.json()).ok, true);
        assert.equal(spawns.length, 1);
        assert.equal(spawns[0].cmd, fakeVlc);
        assert.deepEqual(spawns[0].args, [
          "--meta-title=Nova Station",
          "http://panel.example.com:8080/movie/u1/p1/501.mkv"
        ]);
        assert.equal(spawns[0].opts.shell, false);

        const badRes = await fetch(`${baseUrl}/api/open-vlc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "file:///C:/Windows/win.ini" })
        });
        assert.equal(badRes.status, 400);
      },
      { vlcPathOverride: fakeVlc, spawnImpl: mockSpawn }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test("desktop-app helpers build app-mode args, detect browsers, and probe server health", async () => {
  const args = buildDesktopAppArgs("http://127.0.0.1:3000", "C:\\temp\\netfilla-profile");
  assert.equal(args.includes("--app=http://127.0.0.1:3000"), true);
  assert.equal(args.includes("--user-data-dir=C:\\temp\\netfilla-profile"), true);
  assert.equal(args.includes("--class=NetFillaIPTV"), true);

  const edgeFound = findDesktopBrowser({
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF" },
    browserPathOverride: "",
    existsSyncImpl: (p) => p === "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"
  });
  assert.deepEqual(edgeFound, {
    kind: "edge",
    path: "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"
  });

  const chromeFallback = findDesktopBrowser({
    platform: "win32",
    env: { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF" },
    browserPathOverride: "",
    existsSyncImpl: (p) => p === "C:\\PF\\Google\\Chrome\\Application\\chrome.exe"
  });
  assert.deepEqual(chromeFallback, {
    kind: "chrome",
    path: "C:\\PF\\Google\\Chrome\\Application\\chrome.exe"
  });

  const missing = findDesktopBrowser({
    platform: "win32",
    browserPathOverride: "",
    existsSyncImpl: () => false
  });
  assert.equal(missing, null);

  await withTestServer(globalThis.fetch, async (baseUrl) => {
    const ready = await probeAppHealth(baseUrl);
    assert.equal(ready.status, "ready");
    assert.equal(ready.data.name, "iptv-smart-player-web");
  });
});

test("POST /api/xtream/auth summaryOnly and POST /api/xtream/browse paginate, filter, search, and load single category on demand", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-browse-test-"));
  let remoteAuthHits = 0;
  const mockFetch = async (url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    const categoryId = u.searchParams.get("category_id") || "";

    if (action === "auth") {
      remoteAuthHits += 1;
      if (u.searchParams.get("password") !== "p2") {
        return new Response(JSON.stringify({ user_info: { auth: 0 } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ user_info: { auth: 1, status: "Active", username: "u2" } }),
        { status: 200 }
      );
    }
    if (action === "get_vod_categories") {
      return new Response(JSON.stringify([{ category_id: "10", category_name: "Action" }, { category_id: "11", category_name: "Comedy" }]), { status: 200 });
    }
    if (action === "get_series_categories") {
      return new Response(JSON.stringify([{ category_id: "20", category_name: "Sci-Fi" }]), { status: 200 });
    }
    if (action === "get_live_categories") {
      return new Response(JSON.stringify([{ category_id: "30", category_name: "News" }]), { status: 200 });
    }
    if (action === "get_vod_streams") {
      if (categoryId === "11") {
        return new Response(JSON.stringify([{ stream_id: 99, name: "Instant Comedy", category_id: "11", added: "200" }]), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          { stream_id: 1, name: "Alpha Run", category_id: "10", added: "100" },
          { stream_id: 2, name: "Beta Mission", category_id: "10", added: "300" },
          { stream_id: 3, name: "Comedy Night", category_id: "11", added: "200" }
        ]),
        { status: 200 }
      );
    }
    if (action === "get_series") {
      return new Response(JSON.stringify([{ series_id: 10, name: "Star Horizon", category_id: "20" }]), { status: 200 });
    }
    if (action === "get_live_streams") {
      return new Response(JSON.stringify([{ stream_id: 50, name: "World News 24", category_id: "30" }]), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const creds = { serverUrl: "http://panel.example.com:8080", username: "u2", password: "p2", output: "m3u8" };

        const auth1 = await fetch(`${baseUrl}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, summaryOnly: true })
        });
        assert.equal(auth1.status, 200);
        const auth1Data = await auth1.json();
        assert.equal(auth1Data.cached, false);
        assert.equal(auth1Data.catalog, undefined);

        // Before full VOD section is synced, browsing a specific categoryId fetches only that category on demand
        const onDemandCat = await fetch(`${baseUrl}/api/xtream/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "vod", categoryId: "11", offset: 0, limit: 10 })
        });
        assert.equal(onDemandCat.status, 200);
        const onDemandData = await onDemandCat.json();
        assert.equal(onDemandData.items.length, 1);
        assert.equal(onDemandData.items[0].name, "Instant Comedy");

        // Now sync sections with summaryOnly: true
        const vodSync = await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "vod", categories: auth1Data.categories.vodCategories, summaryOnly: true })
        });
        assert.equal(vodSync.status, 200);
        const vodSyncData = await vodSync.json();
        assert.equal(vodSyncData.count, 3);
        assert.equal(vodSyncData.items, undefined);
        assert.equal(vodSyncData.latestMovies[0].name, "Beta Mission");

        await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "series", categories: auth1Data.categories.seriesCategories, summaryOnly: true })
        });
        await fetch(`${baseUrl}/api/xtream/section`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "live", categories: auth1Data.categories.liveCategories, summaryOnly: true })
        });

        // Paginate 2 items at a time
        const page1 = await fetch(`${baseUrl}/api/xtream/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "vod", categoryId: "ALL", offset: 0, limit: 2 })
        });
        const page1Data = await page1.json();
        assert.equal(page1Data.total, 3);
        assert.equal(page1Data.hasMore, true);
        assert.equal(page1Data.items.length, 2);

        const page2 = await fetch(`${baseUrl}/api/xtream/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "vod", categoryId: "ALL", offset: 2, limit: 2 })
        });
        const page2Data = await page2.json();
        assert.equal(page2Data.hasMore, false);
        assert.equal(page2Data.items.length, 1);

        // Global search across all sections
        const searchAll = await fetch(`${baseUrl}/api/xtream/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "all", q: "star" })
        });
        const searchData = await searchAll.json();
        assert.equal(searchData.series.length, 1);
        assert.equal(searchData.series[0].name, "Star Horizon");
        assert.equal(searchData.movies.length, 0);

        // Repeat summaryOnly auth hits per-section disk cache cleanly
        const authCached = await fetch(`${baseUrl}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, summaryOnly: true })
        });
        const authCachedData = await authCached.json();
        assert.equal(authCachedData.cached, true);
        assert.equal(authCachedData.catalog, undefined);
        assert.equal(authCachedData.counts.movies, 3);
        assert.equal(authCachedData.homePreview.latestMovies[0].name, "Beta Mission");

        // Invalid section rejected cleanly
        const badBrowse = await fetch(`${baseUrl}/api/xtream/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, section: "unknown" })
        });
        assert.equal(badBrowse.status, 400);
      },
      { cacheDir: tmpDir }
    );

    // Fresh server instance with empty in-memory cache reloads per-section files from disk without hitting remote auth
    await withTestServer(
      mockFetch,
      async (baseUrl2) => {
        const creds = { serverUrl: "http://panel.example.com:8080", username: "u2", password: "p2", output: "m3u8" };
        const hitsBeforeRestart = remoteAuthHits;
        const coldRestartAuth = await fetch(`${baseUrl2}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, summaryOnly: true })
        });
        const coldData = await coldRestartAuth.json();
        assert.equal(coldData.cached, true);
        assert.equal(coldData.counts.movies, 3);
        assert.equal(coldData.counts.series, 1);
        assert.equal(coldData.counts.liveChannels, 1);
        assert.equal(remoteAuthHits, hitsBeforeRestart);

        // Wrong password must still fail auth instead of using cached catalog
        const wrongPass = await fetch(`${baseUrl2}/api/xtream/auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...creds, password: "wrong", summaryOnly: true })
        });
        assert.equal(wrongPass.status, 401);
      },
      { cacheDir: tmpDir }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test("Backend /api/catalog/* and /api/play/* hide all Xtream credentials/URLs from frontend and work via env vars", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-env-test-"));
  const fakeVlc = path.join(tmpDir, "vlc.exe");
  await fs.writeFile(fakeVlc, "dummy");
  const spawns = [];
  const mockSpawn = (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    return { unref() {} };
  };

  const mockFetch = async (url, init = {}) => {
    if (url === "http://panel.example.com:8080/movie/secret_user/secret_pass/501.mp4") {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: init.headers?.Range ? 206 : 200,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-3/4" }
      });
    }
    if (url === "http://panel.example.com:8080/live/secret_user/secret_pass/701.m3u8") {
      return new Response("#EXTM3U\n#EXTINF:6,\nhttp://99.88.77.66/seg/secret_user/seg01.ts\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" }
      });
    }
    if (url === "http://99.88.77.66/seg/secret_user/seg01.ts") {
      return new Response("TS_SEGMENT_OK", { status: 200, headers: { "content-type": "video/mp2t" } });
    }

    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    if (action === "auth") {
      return new Response(JSON.stringify({ user_info: { auth: 1, status: "Active", username: "secret_user", exp_date: "1999999999" } }), { status: 200 });
    }
    if (action === "get_vod_categories") return new Response(JSON.stringify([{ category_id: "10", category_name: "Sci-Fi" }]), { status: 200 });
    if (action === "get_series_categories") return new Response(JSON.stringify([{ category_id: "20", category_name: "Drama" }]), { status: 200 });
    if (action === "get_live_categories") return new Response(JSON.stringify([{ category_id: "30", category_name: "News" }]), { status: 200 });
    if (action === "get_vod_streams") {
      return new Response(
        JSON.stringify([{
          stream_id: 501,
          name: "Solaris",
          category_id: "10",
          container_extension: "mp4",
          stream_icon: "http://panel.example.com:8080/images/secret_user_poster.jpg"
        }]),
        { status: 200 }
      );
    }
    if (action === "get_series") {
      return new Response(JSON.stringify([{ series_id: 601, name: "Orbit", category_id: "20", cover: "https://image.tmdb.org/t/p/w500/orbit.jpg" }]), { status: 200 });
    }
    if (action === "get_live_streams") {
      return new Response(JSON.stringify([{ stream_id: 701, name: "Global TV", category_id: "30" }]), { status: 200 });
    }
    if (action === "get_vod_info") {
      return new Response(JSON.stringify({ info: { plot: "Space drama" }, movie_data: { stream_id: 501, container_extension: "mp4" } }), { status: 200 });
    }
    if (action === "get_series_info") {
      return new Response(JSON.stringify({
        info: { name: "Orbit" },
        seasons: [{ season_number: 1, name: "Season 1" }],
        episodes: { "1": [{ id: "9001", episode_num: 1, title: "Pilot", container_extension: "mkv" }] }
      }), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  const assertNoSecrets = (rawText) => {
    assert.equal(rawText.includes("panel.example.com"), false);
    assert.equal(rawText.includes("secret_user"), false);
    assert.equal(rawText.includes("secret_pass"), false);
    assert.equal(rawText.includes("99.88.77.66"), false);
    assert.equal(rawText.includes("1999999999"), false);
  };

  try {
    // Missing preset & empty env returns configured: false cleanly
    await withTestServer(
      mockFetch,
      async (unconfUrl) => {
        const res = await fetch(`${unconfUrl}/api/catalog/bootstrap`);
        const json = await res.json();
        assert.equal(json.configured, false);
      },
      { cacheDir: tmpDir, xtreamConfigPath: path.join(tmpDir, "missing.json"), env: {} }
    );

    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const bootRes = await fetch(`${baseUrl}/api/catalog/bootstrap`);
        assert.equal(bootRes.status, 200);
        const bootText = await bootRes.text();
        assertNoSecrets(bootText);
        const bootData = JSON.parse(bootText);
        assert.equal(bootData.configured, true);
        assert.equal(bootData.profileName, "Private Cinema");
        assert.equal(bootData.vlcAvailable, true);
        assert.equal(bootData.baseUrl, undefined);
        assert.equal(bootData.accountInfo, undefined);

        for (const sec of ["vod", "series", "live"]) {
          const syncRes = await fetch(`${baseUrl}/api/catalog/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ section: sec })
          });
          assert.equal(syncRes.status, 200);
          assertNoSecrets(await syncRes.text());
        }

        const browseRes = await fetch(`${baseUrl}/api/catalog/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ section: "vod", categoryId: "ALL", offset: 0, limit: 10 })
        });
        assert.equal(browseRes.status, 200);
        const browseText = await browseRes.text();
        assertNoSecrets(browseText);
        const browseData = JSON.parse(browseText);
        assert.equal(browseData.items[0].url, "/api/play/movie/501.mp4");
        assert.equal(browseData.items[0].poster, ""); // Credential-bearing poster stripped

        const seriesDetailsRes = await fetch(`${baseUrl}/api/catalog/details`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mediaType: "series", id: "601" })
        });
        assert.equal(seriesDetailsRes.status, 200);
        const detailsText = await seriesDetailsRes.text();
        assertNoSecrets(detailsText);
        const detailsData = JSON.parse(detailsText);
        assert.equal(detailsData.episodesBySeason["1"][0].url, "/api/play/series/9001.mkv");

        // Playback relay works without exposing upstream URLs
        const moviePlayRes = await fetch(`${baseUrl}/api/play/movie/501.mp4`, {
          headers: { Range: "bytes=0-3" }
        });
        assert.equal(moviePlayRes.status, 206);
        assert.equal(moviePlayRes.headers.get("x-final-url"), null);

        // Live HLS manifest rewrites upstream segment URLs into opaque /api/play/seg/<token> paths
        const m3u8Res = await fetch(`${baseUrl}/api/play/live/701.m3u8`);
        assert.equal(m3u8Res.status, 200);
        const m3u8Text = await m3u8Res.text();
        assertNoSecrets(m3u8Text);
        const segMatch = m3u8Text.match(/\/api\/play\/seg\/[a-f0-9]+\.ts/);
        assert.ok(segMatch, "Rewritten HLS segment path should exist");

        const segRes = await fetch(`${baseUrl}${segMatch[0]}`);
        assert.equal(segRes.status, 200);
        assert.equal(await segRes.text(), "TS_SEGMENT_OK");

        // VLC desktop launcher resolves /api/play/... server-side without revealing creds to browser
        const vlcRes = await fetch(`${baseUrl}/api/open-vlc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "/api/play/movie/501.mp4", title: "Solaris" })
        });
        assert.equal(vlcRes.status, 200);
        assert.equal(spawns[0].args[1], "http://panel.example.com:8080/movie/secret_user/secret_pass/501.mp4");

        // In PUBLIC_BACKEND_ONLY mode, raw legacy /api/xtream/* and /api/proxy endpoints are disabled (404)
        assert.equal((await fetch(`${baseUrl}/api/xtream/preset`)).status, 404);
        assert.equal((await fetch(`${baseUrl}/api/xtream/auth`, { method: "POST", body: "{}" })).status, 404);
        assert.equal((await fetch(`${baseUrl}/api/proxy?url=https://example.com`)).status, 404);
      },
      {
        cacheDir: tmpDir,
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        vlcPathOverride: fakeVlc,
        spawnImpl: mockSpawn,
        env: {
          PUBLIC_BACKEND_ONLY: "1",
          XTREAM_PROFILE_NAME: "Private Cinema",
          XTREAM_SERVER_URL: "http://panel.example.com:8080",
          XTREAM_USERNAME: "secret_user",
          XTREAM_PASSWORD: "secret_pass",
          XTREAM_OUTPUT: "m3u8"
        }
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test("Frontend HTML and app.js contain zero Xtream UI text and include Artplayer + Classic ad-free players with audio/subtitle controls", async () => {
  await withTestServer(globalThis.fetch, async (baseUrl) => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const appJs = await (await fetch(`${baseUrl}/app.js`)).text();
    const artVendor = await fetch(`${baseUrl}/vendor/artplayer.js`);
    assert.equal(artVendor.status, 200);
    assert.match(artVendor.headers.get("content-type"), /javascript/);
    assert.doesNotMatch(html, /xtream/i);
    assert.doesNotMatch(appJs, /\/api\/xtream/i);
    assert.match(html, /Movies/);
    assert.match(html, /Web Series/);
    assert.match(html, /Live TV/);
    assert.match(html, /player-mode-classic/);
    assert.match(html, /player-mode-pro/);
    assert.match(html, /artplayer-container/);
    assert.match(html, /player-audio-select/);
    assert.match(html, /player-sub-select/);
    assert.match(html, /player-sub-file-input/);
    assert.match(html, /profile-name-form/);
    assert.match(appJs, /Artplayer/);
    assert.match(appJs, /convertSrtToVtt/);
  });
});

test("Vercel mode locks legacy endpoints, clamps VOD Range chunks <= 2 MiB, auto-hydrates cold containers, and shares AES-GCM HLS tokens statelessly", async () => {
  const twoMiB = 2 * 1024 * 1024;
  const recordedMovieRanges = [];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-vercel-test-"));

  const createIsolatedMockFetch = () => async (url, init = {}) => {
    if (url === "http://panel.example.com:8080/movie/u_v/p_v/801.mp4") {
      recordedMovieRanges.push(init.headers?.Range || null);
      return new Response(new Uint8Array([9, 8, 7, 6]), {
        status: init.headers?.Range ? 206 : 200,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-3/10000000" }
      });
    }
    if (url === "http://panel.example.com:8080/live/u_v/p_v/802.m3u8") {
      return new Response("#EXTM3U\n#EXTINF:6,\nhttp://77.66.55.44/hls/u_v/chunk01.ts\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" }
      });
    }
    if (url === "http://77.66.55.44/hls/u_v/chunk01.ts") {
      return new Response("STATELESS_TS_OK", { status: 200, headers: { "content-type": "video/mp2t" } });
    }
    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    if (action === "auth") {
      return new Response(JSON.stringify({ user_info: { auth: 1, status: "Active", username: "u_v" } }), { status: 200 });
    }
    if (action === "get_vod_categories") return new Response(JSON.stringify([{ category_id: "1", category_name: "Action" }]), { status: 200 });
    if (action === "get_series_categories") return new Response(JSON.stringify([{ category_id: "2", category_name: "Sci-Fi" }]), { status: 200 });
    if (action === "get_live_categories") return new Response(JSON.stringify([{ category_id: "3", category_name: "News" }]), { status: 200 });
    if (action === "get_vod_streams") {
      return new Response(JSON.stringify([{ stream_id: 801, name: "Cold Start Movie", category_id: "1", container_extension: "mp4" }]), { status: 200 });
    }
    if (action === "get_series") {
      return new Response(JSON.stringify([{ series_id: 901, name: "Cold Series", category_id: "2" }]), { status: 200 });
    }
    if (action === "get_live_streams") {
      return new Response(JSON.stringify([{ stream_id: 802, name: "Cold Live", category_id: "3" }]), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  const vercelEnv = {
    VERCEL: "1",
    XTREAM_PROFILE_NAME: "Vercel Profile",
    XTREAM_SERVER_URL: "http://panel.example.com:8080",
    XTREAM_USERNAME: "u_v",
    XTREAM_PASSWORD: "p_v",
    XTREAM_OUTPUT: "m3u8"
  };

  try {
    assert.equal(typeof vercelHandler, "function");
    assert.equal(typeof createRequestHandler, "function");

    // Container 1 (fresh /tmp cacheDir + VERCEL=1)
    await withTestServer(
      createIsolatedMockFetch(),
      async (container1Url) => {
        // Legacy endpoints auto-locked in VERCEL mode
        assert.equal((await fetch(`${container1Url}/api/xtream/preset`)).status, 404);
        assert.equal((await fetch(`${container1Url}/api/proxy?url=https://example.com`)).status, 404);

        // Range clamping on /api/play/movie/... when VERCEL=1
        await fetch(`${container1Url}/api/play/movie/801.mp4`);
        await fetch(`${container1Url}/api/play/movie/801.mp4`, { headers: { Range: "bytes=0-" } });
        await fetch(`${container1Url}/api/play/movie/801.mp4`, { headers: { Range: "bytes=0-10485759" } });
        await fetch(`${container1Url}/api/play/movie/801.mp4`, { headers: { Range: "bytes=100-999" } });
        assert.deepEqual(recordedMovieRanges, [
          `bytes=0-${twoMiB - 1}`,
          `bytes=0-${twoMiB - 1}`,
          `bytes=0-${twoMiB - 1}`,
          "bytes=100-999"
        ]);

        // Cold container browse auto-hydrates without prior /api/catalog/sync call
        const browseRes = await fetch(`${container1Url}/api/catalog/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ section: "vod", categoryId: "ALL", offset: 0, limit: 10 })
        });
        assert.equal(browseRes.status, 200);
        const browseData = await browseRes.json();
        assert.equal(browseData.items.length, 1);
        assert.equal(browseData.items[0].name, "Cold Start Movie");
        assert.equal(browseData.items[0].url, "/api/play/movie/801.mp4");

        // Mint HLS segment token on Container 1, then fetch that exact segment from a brand-new Container 2!
        const m3u8Res = await fetch(`${container1Url}/api/play/live/802.m3u8`);
        assert.equal(m3u8Res.status, 200);
        const m3u8Text = await m3u8Res.text();
        const segMatch = m3u8Text.match(/\/api\/play\/seg\/([a-f0-9]+)\.ts/);
        assert.ok(segMatch, "Stateless hex token should exist in rewritten m3u8");

        await withTestServer(
          createIsolatedMockFetch(),
          async (container2Url) => {
            const segRes = await fetch(`${container2Url}${segMatch[0]}`);
            assert.equal(segRes.status, 200);
            assert.equal(await segRes.text(), "STATELESS_TS_OK");

            const tampered = await fetch(`${container2Url}/api/play/seg/${"0".repeat(64)}.ts`);
            assert.equal(tampered.status, 404);
          },
          {
            cacheDir: path.join(tmpDir, "c2"),
            xtreamConfigPath: path.join(tmpDir, "missing.json"),
            env: vercelEnv
          }
        );
      },
      {
        cacheDir: path.join(tmpDir, "c1"),
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        env: vercelEnv
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("createRequestHandler awaits full response stream flush, maps upstream 551 cleanly, and supports ?compat=webm", async () => {
  assert.equal(vercelConfig?.maxDuration, 300);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-flush-test-"));

  const delayedFetch = async (url) => {
    if (url.endsWith("/999.mkv")) {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("CHUNK1_"));
          await new Promise((r) => setTimeout(r, 60));
          controller.enqueue(new TextEncoder().encode("CHUNK2_END"));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 206,
        headers: {
          "content-type": "video/x-matroska",
          "content-range": "bytes 0-16/100",
          "content-length": "17"
        }
      });
    }
    if (url.endsWith("/551.mkv")) {
      return new Response("<html>error</html>", {
        status: 551,
        headers: { "content-type": "text/html" }
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const handler = createRequestHandler({
      fetchImpl: delayedFetch,
      cacheDir: tmpDir,
      xtreamConfigPath: path.join(tmpDir, "missing.json"),
      env: {
        VERCEL: "1",
        XTREAM_SERVER_URL: "http://panel.example.com:8080",
        XTREAM_USERNAME: "u1",
        XTREAM_PASSWORD: "p1",
        XTREAM_OUTPUT: "m3u8"
      }
    });

    // Verify handler resolves ONLY AFTER delayed chunks are completely flushed to res
    const req = new PassThrough();
    req.url = "/api/play/movie/999.mkv?compat=webm";
    req.method = "GET";
    req.headers = { host: "example.vercel.app", range: "bytes=0-16" };
    req.end();

    const chunks = [];
    let statusWritten = 0;
    let headersWritten = {};
    const res = new PassThrough();
    res.writeHead = (status, hdrs) => {
      statusWritten = status;
      headersWritten = hdrs;
    };
    res.on("data", (buf) => chunks.push(buf));

    let finishedBeforeResolve = false;
    res.on("finish", () => {
      finishedBeforeResolve = true;
    });

    await handler(req, res);
    assert.equal(finishedBeforeResolve, true, "Handler must not resolve before response finishes flushing");
    assert.equal(statusWritten, 206);
    assert.equal(headersWritten["content-type"], "video/webm");
    assert.equal(Buffer.concat(chunks).toString("utf8"), "CHUNK1_CHUNK2_END");

    // Verify upstream 551 maps cleanly to JSON 502 instead of piping HTML into <video>
    await withTestServer(
      delayedFetch,
      async (baseUrl) => {
        const errRes = await fetch(`${baseUrl}/api/play/movie/551.mkv`);
        assert.equal(errRes.status, 502);
        const errJson = await errRes.json();
        assert.match(errJson.error, /HTTP 551/);
      },
      {
        cacheDir: tmpDir,
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        env: {
          VERCEL: "1",
          XTREAM_SERVER_URL: "http://panel.example.com:8080",
          XTREAM_USERNAME: "u1",
          XTREAM_PASSWORD: "p1",
          XTREAM_OUTPUT: "m3u8"
        }
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Proxy translates HEAD to GET Range bytes=0-0 (avoids upstream HTTP 520), normalizes Accept-Ranges, retries transient 520, and player UI keeps Back/Close/Retry visible", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-head-retry-"));
  const upstreamCalls = [];
  let retryMovieAttempts = 0;

  const mockFetch = async (url, init = {}) => {
    upstreamCalls.push({ url, method: init.method, range: init.headers?.Range || null });
    // Reject HTTP HEAD with 520 just like live IPTV edge servers do
    if (init.method === "HEAD") {
      return new Response("", { status: 520 });
    }
    if (url.endsWith("/777.mkv")) {
      return new Response(new Uint8Array([0x1a]), {
        status: 206,
        headers: {
          "content-type": "video/x-matroska",
          "content-range": "bytes 0-0/987654321",
          "accept-ranges": "0-987654321"
        }
      });
    }
    if (url.endsWith("/888.mkv")) {
      retryMovieAttempts += 1;
      if (retryMovieAttempts === 1) {
        return new Response("temp edge 520", { status: 520 });
      }
      return new Response("RECOVERED_BYTES", {
        status: 206,
        headers: {
          "content-type": "video/x-matroska",
          "content-range": "bytes 0-14/100",
          "accept-ranges": "0-100"
        }
      });
    }
    return new Response("blocked", { status: 403 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        // 1. HEAD /api/play/movie/777.mkv translates to GET Range: bytes=0-0, normalizes Accept-Ranges & returns 200 OK
        const headRes = await fetch(`${baseUrl}/api/play/movie/777.mkv`, { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("accept-ranges"), "bytes");
        assert.equal(headRes.headers.get("content-length"), "987654321");
        assert.equal(headRes.headers.get("content-type"), "video/x-matroska");
        assert.equal(upstreamCalls.some((c) => c.method === "HEAD"), false);
        assert.equal(upstreamCalls[0].method, "GET");
        assert.equal(upstreamCalls[0].range, "bytes=0-0");

        // 2. Transient HTTP 520 recovers cleanly via automatic retry
        const retryRes = await fetch(`${baseUrl}/api/play/movie/888.mkv`);
        assert.equal(retryRes.status, 206);
        assert.equal(retryRes.headers.get("accept-ranges"), "bytes");
        assert.equal(await retryRes.text(), "RECOVERED_BYTES");
        assert.equal(retryMovieAttempts, 2);

        // 3. Persistent 403 under Vercel reports cloudBlocked explanation without leaking credentials/host
        const errRes = await fetch(`${baseUrl}/api/play/movie/999.mkv`);
        assert.equal(errRes.status, 502);
        const errText = await errRes.text();
        assert.equal(errText.includes("secret_"), false);
        const errJson = JSON.parse(errText);
        assert.equal(errJson.cloudBlocked, true);
        assert.equal(errJson.upstreamStatus, 403);
        assert.match(errJson.error, /HTTP 403/);

        // 4. Frontend keeps Back/Close/Retry buttons and parallel sync without HEAD error probes
        const html = await (await fetch(`${baseUrl}/`)).text();
        const appJs = await (await fetch(`${baseUrl}/app.js`)).text();
        assert.match(html, /id="player-back-btn"/);
        assert.match(html, /id="close-player-btn"/);
        assert.match(html, /id="player-retry-btn"/);
        assert.equal(appJs.includes('method: "HEAD"'), false);
        assert.match(appJs, /RECONNECT_TIME_MAX = 0/);
        assert.match(appJs, /quickLoadStarterPreview/);
      },
      {
        cacheDir: tmpDir,
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        env: {
          VERCEL: "1",
          XTREAM_SERVER_URL: "http://panel.example.com:8080",
          XTREAM_USERNAME: "secret_u",
          XTREAM_PASSWORD: "secret_p",
          XTREAM_OUTPUT: "m3u8"
        }
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Redesigned web UI integrates native APK LibVLC bridge and omits AI-slop poster star clutter", async () => {
  await withTestServer(globalThis.fetch, async (baseUrl) => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const css = await (await fetch(`${baseUrl}/styles.css`)).text();
    const appJs = await (await fetch(`${baseUrl}/app.js`)).text();

    assert.match(html, /id="desktop-top-nav"/);
    assert.match(html, /id="main-bottom-nav"/);
    assert.match(css, /\.poster-frame/);
    assert.match(css, /\.top-nav-link/);
    assert.match(appJs, /window\.NetFillaNative/);
    assert.match(appJs, /openPlayer/);
    assert.equal(appJs.includes("★ 0"), false);
  });
});

test("Website includes iOS PWA manifest/icons, Artplayer track setting sync, and catalog sort support", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-web-enhance-test-"));
  const mockFetch = async (url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    if (action === "auth") return new Response(JSON.stringify({ user_info: { auth: 1 } }), { status: 200 });
    if (action === "get_vod_categories") return new Response(JSON.stringify([{ category_id: "1", category_name: "Action" }]), { status: 200 });
    if (action === "get_series_categories" || action === "get_live_categories") return new Response("[]", { status: 200 });
    if (action === "get_vod_streams") {
      return new Response(
        JSON.stringify([
          { stream_id: 10, name: "Zulu Movie", category_id: "1", rating: "6.5", added: "100", container_extension: "mp4" },
          { stream_id: 20, name: "Alpha Movie", category_id: "1", rating: "9.1", added: "300", container_extension: "mp4" },
          { stream_id: 30, name: "Mid Movie", category_id: "1", rating: "7.8", added: "200", container_extension: "mp4" }
        ]),
        { status: 200 }
      );
    }
    return new Response("[]", { status: 200 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const html = await (await fetch(`${baseUrl}/`)).text();
        const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        const iconRes = await fetch(`${baseUrl}/app-icon.svg`);
        const appleIconRes = await fetch(`${baseUrl}/apple-touch-icon.png`);
        const icon192Res = await fetch(`${baseUrl}/icon-192.png`);
        const swRes = await fetch(`${baseUrl}/sw.js`);
        const appJs = await (await fetch(`${baseUrl}/app.js`)).text();

        assert.equal(manifestRes.status, 200);
        assert.match(manifestRes.headers.get("content-type"), /manifest\+json/);
        const manifest = await manifestRes.json();
        assert.equal(manifest.short_name, "NetFilla");
        assert.equal(manifest.icons.some((x) => x.src === "/icon-192.png" && x.type === "image/png"), true);
        assert.equal(iconRes.status, 200);
        assert.equal(appleIconRes.status, 200);
        assert.match(appleIconRes.headers.get("content-type"), /image\/png/);
        assert.equal(icon192Res.status, 200);
        assert.equal(swRes.status, 200);
        assert.match(swRes.headers.get("content-type"), /javascript/);

        assert.match(html, /apple-mobile-web-app-capable/);
        assert.match(html, /apple-touch-icon\.png/);
        assert.match(html, /id="movies-sort-select"/);
        assert.match(html, /id="movies-filter-input"/);
        assert.match(html, /id="hero-switcher"/);
        assert.match(html, /id="ios-install-guide"/);
        assert.match(appJs, /syncArtplayerTrackSettings/);
        assert.match(appJs, /vlc-x-callback:\/\//);
        assert.match(appJs, /serviceWorker\.register\("\/sw\.js"\)/);

        const ratedRes = await fetch(`${baseUrl}/api/catalog/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ section: "vod", sort: "rating", offset: 0, limit: 10 })
        });
        assert.equal(ratedRes.status, 200);
        const rated = await ratedRes.json();
        assert.deepEqual(
          rated.items.map((x) => x.name),
          ["Alpha Movie", "Mid Movie", "Zulu Movie"]
        );

        const azRes = await fetch(`${baseUrl}/api/catalog/browse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ section: "vod", sort: "az", offset: 0, limit: 10 })
        });
        const az = await azRes.json();
        assert.deepEqual(
          az.items.map((x) => x.name),
          ["Alpha Movie", "Mid Movie", "Zulu Movie"]
        );
      },
      {
        cacheDir: tmpDir,
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        env: {
          VERCEL: "1",
          XTREAM_SERVER_URL: "http://panel.example.com:8080",
          XTREAM_USERNAME: "u_sort",
          XTREAM_PASSWORD: "p_sort",
          XTREAM_OUTPUT: "m3u8"
        }
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Home page shows Trending Movies instead of Top Web Series and prioritizes popular/high-rated movies", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "netfilla-trending-test-"));
  const mockFetch = async (url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action") || "auth";
    if (action === "auth") return new Response(JSON.stringify({ user_info: { auth: 1 } }), { status: 200 });
    if (action === "get_vod_categories") {
      return new Response(
        JSON.stringify([
          { category_id: "1", category_name: "WWE" },
          { category_id: "2", category_name: "MOST VIEWED MOVIES" },
          { category_id: "3", category_name: "BOLLYWOOD (2025-2026)" }
        ]),
        { status: 200 }
      );
    }
    if (action === "get_series_categories" || action === "get_live_categories") {
      return new Response("[]", { status: 200 });
    }
    if (action === "get_vod_streams") {
      const cid = u.searchParams.get("category_id");
      const items = [
        { stream_id: 1, name: "Weekly Wrestling Recap", category_id: "1", rating: "0", added: "1790000000", stream_icon: "https://img.example.com/1.jpg", container_extension: "mp4" },
        { stream_id: 2, name: "Top Blockbuster", category_id: "2", rating: "9.2", added: "1789900000", stream_icon: "https://img.example.com/2.jpg", container_extension: "mkv" },
        { stream_id: 3, name: "Recent Hit", category_id: "3", rating: "8.8", added: "1789950000", stream_icon: "https://img.example.com/3.jpg", container_extension: "mp4" },
        { stream_id: 4, name: "Older Movie", category_id: "3", rating: "6.0", added: "1750000000", stream_icon: "https://img.example.com/4.jpg", container_extension: "mp4" }
      ];
      return new Response(
        JSON.stringify(cid ? items.filter((x) => x.category_id === cid) : items),
        { status: 200 }
      );
    }
    return new Response("[]", { status: 200 });
  };

  try {
    await withTestServer(
      mockFetch,
      async (baseUrl) => {
        const html = await (await fetch(`${baseUrl}/`)).text();
        assert.match(html, />Trending Movies</);
        assert.equal(html.includes(">Top Web Series<"), false);

        const syncRes = await fetch(`${baseUrl}/api/catalog/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ section: "vod" })
        });
        assert.equal(syncRes.status, 200);
        const syncJson = await syncRes.json();
        assert.ok(Array.isArray(syncJson.trendingMovies));
        assert.equal(syncJson.trendingMovies[0].name, "Top Blockbuster");
        assert.equal(syncJson.trendingMovies[1].name, "Recent Hit");
        assert.equal(syncJson.trendingMovies[syncJson.trendingMovies.length - 1].name, "Weekly Wrestling Recap");

        const bootRes = await fetch(`${baseUrl}/api/catalog/bootstrap`);
        const bootJson = await bootRes.json();
        assert.equal(bootJson.homePreview.trendingMovies[0].name, "Top Blockbuster");
      },
      {
        cacheDir: tmpDir,
        xtreamConfigPath: path.join(tmpDir, "missing.json"),
        env: {
          VERCEL: "1",
          XTREAM_SERVER_URL: "http://panel.example.com:8080",
          XTREAM_USERNAME: "u_trend",
          XTREAM_PASSWORD: "p_trend",
          XTREAM_OUTPUT: "m3u8"
        }
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Movi Player slim WASM assets, Vercel headers, and HTTP stream controls are wired cleanly", async () => {
  await withTestServer(globalThis.fetch, async (baseUrl) => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const css = await (await fetch(`${baseUrl}/styles.css`)).text();
    const appJs = await (await fetch(`${baseUrl}/app.js`)).text();
    const moviJs = await fetch(`${baseUrl}/vendor/movi-player/element.slim.global.js`);
    const moviWasm = await fetch(`${baseUrl}/vendor/movi-player/movi.wasm`);

    assert.equal(moviJs.status, 200);
    assert.match(moviJs.headers.get("content-type"), /javascript/);
    assert.equal(moviWasm.status, 200);
    assert.match(moviWasm.headers.get("content-type"), /application\/wasm/);
    const wasmBytes = new Uint8Array(await moviWasm.arrayBuffer());
    assert.deepEqual(Array.from(wasmBytes.slice(0, 4)), [0x00, 0x61, 0x73, 0x6d]);

    assert.match(html, /id="player-mode-movi"/);
    assert.match(html, /id="movi-container"/);
    assert.match(css, /#movi-container/);
    assert.match(appJs, /ensureMoviLoaded/);
    assert.match(appJs, /mountMoviStream/);
    assert.match(appJs, /selectAudioTrack/);
    assert.match(appJs, /selectSubtitleTrack/);
    assert.match(appJs, /addSubtitleFile/);
    assert.match(appJs, /wasmurl/);
    assert.equal(appJs.includes('method: "HEAD"'), false);

    const vercelRaw = await fs.readFile(path.resolve(process.cwd(), "vercel.json"), "utf8");
    const vercel = JSON.parse(vercelRaw);
    assert.equal(vercel.outputDirectory, "public");
    assert.ok(vercel.functions && vercel.functions["api/index.js"]);
    await fs.access(path.resolve(process.cwd(), "api/index.js"));
    const apiMod = await import("../api/index.js");
    assert.equal(typeof apiMod.default, "function");
    assert.equal(apiMod.config?.maxDuration, 300);

    const wasmHeaderRule = (vercel.headers || []).find((h) => String(h.source || "").includes("wasm"));
    assert.ok(wasmHeaderRule, "vercel.json must configure application/wasm header rule");
    assert.equal(
      wasmHeaderRule.headers.some((h) => h.key === "Content-Type" && h.value === "application/wasm"),
      true
    );
    assert.equal(vercelRaw.includes("Cross-Origin-Embedder-Policy"), false);
  });
});





