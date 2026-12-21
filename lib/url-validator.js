/**
 * Validate external HTTP/HTTPS URLs used by M3U import and stream proxying.
 * Rejects non-HTTP schemes such as file:, javascript:, or data:.
 */
export function validateStreamUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "URL must be a string." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "URL cannot be empty." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL format." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "URL must include a hostname." };
  }
  return { ok: true, url: parsed.toString() };
}
