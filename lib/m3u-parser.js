/**
 * Split an #EXTINF line at the first comma outside double-quoted attributes.
 */
function splitExtinfHeader(rawPayload) {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < rawPayload.length; i += 1) {
    const ch = rawPayload[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === "," && !inQuotes) {
      return {
        metaPart: rawPayload.slice(0, i).trim(),
        titlePart: rawPayload.slice(i + 1).trim()
      };
    }
  }
  return { metaPart: rawPayload.trim(), titlePart: "" };
}

/**
 * Parse key="value" or key=value attributes from an #EXTM3U or #EXTINF header.
 */
function parseAttributes(text) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g;
  let match;
  while ((match = attrRegex.exec(text)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] !== undefined ? match[2] : match[3];
    attrs[key] = val.trim();
  }
  return attrs;
}

/**
 * Derive a fallback channel name from a stream URL when #EXTINF has no title.
 */
function deriveTitleFromUrl(rawUrl, index) {
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    if (segment) {
      return decodeURIComponent(segment);
    }
    return parsed.hostname || `Stream ${index + 1}`;
  } catch {
    return `Stream ${index + 1}`;
  }
}

/**
 * Parse an M3U / M3U8 channel playlist into normalized channel and category records.
 * Detects HLS media/variant playlists so the UI can warn when a single stream URL was imported as a list.
 */
export function parseM3U(content) {
  if (typeof content !== "string") {
    return {
      isHlsStreamPlaylist: false,
      epgUrl: null,
      channels: [],
      categories: []
    };
  }

  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  let epgUrl = null;
  let pendingEntry = null;
  let pendingGroup = null;
  let isHlsMediaOrMaster = false;
  const channels = [];
  const categoryCounts = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (line.startsWith("#EXTM3U")) {
      const headerAttrs = parseAttributes(line.slice("#EXTM3U".length));
      epgUrl = headerAttrs["x-tvg-url"] || headerAttrs["url-tvg"] || epgUrl;
      continue;
    }

    if (line.startsWith("#EXT-X-TARGETDURATION") || line.startsWith("#EXT-X-MEDIA-SEQUENCE")) {
      isHlsMediaOrMaster = true;
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF")) {
      isHlsMediaOrMaster = true;
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF".length));
      const label = attrs.name || attrs.resolution || "HLS Variant";
      pendingEntry = {
        name: label,
        logo: "",
        group: "HLS Variants",
        tvgId: "",
        tvgName: "",
        duration: -1
      };
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const payload = line.slice("#EXTINF:".length);
      const { metaPart, titlePart } = splitExtinfHeader(payload);
      const durationMatch = /^(-?\d+(?:\.\d+)?)/.exec(metaPart);
      const duration = durationMatch ? Number(durationMatch[1]) : -1;
      const attrs = parseAttributes(metaPart);

      pendingEntry = {
        name: titlePart || attrs["tvg-name"] || attrs["tvg-id"] || "",
        logo: attrs["tvg-logo"] || attrs.logo || "",
        group: attrs["group-title"] || pendingGroup || "Uncategorized",
        tvgId: attrs["tvg-id"] || "",
        tvgName: attrs["tvg-name"] || "",
        duration
      };
      continue;
    }

    if (line.startsWith("#EXTGRP:")) {
      const grp = line.slice("#EXTGRP:".length).trim();
      if (grp) {
        pendingGroup = grp;
        if (pendingEntry && (!pendingEntry.group || pendingEntry.group === "Uncategorized")) {
          pendingEntry.group = grp;
        }
      }
      continue;
    }

    if (line.startsWith("#")) {
      continue;
    }

    const index = channels.length;
    const entry = pendingEntry || {
      name: "",
      logo: "",
      group: pendingGroup || "Uncategorized",
      tvgId: "",
      tvgName: "",
      duration: -1
    };

    const name = entry.name || deriveTitleFromUrl(line, index);
    const group = entry.group || "Uncategorized";
    categoryCounts.set(group, (categoryCounts.get(group) || 0) + 1);

    channels.push({
      id: `ch_${index}_${name.slice(0, 24).replace(/[^a-zA-Z0-9_-]+/g, "_")}`,
      name,
      url: line,
      logo: entry.logo,
      group,
      tvgId: entry.tvgId,
      tvgName: entry.tvgName,
      duration: Number.isFinite(entry.duration) ? entry.duration : -1
    });

    pendingEntry = null;
    pendingGroup = null;
  }

  const categories = Array.from(categoryCounts.entries()).map(([name, count]) => ({
    name,
    count
  }));

  return {
    isHlsStreamPlaylist: isHlsMediaOrMaster && channels.length > 0 && channels.every((c) => c.group === "Uncategorized" || c.group === "HLS Variants"),
    epgUrl,
    channels,
    categories
  };
}
