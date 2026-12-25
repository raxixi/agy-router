import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MEDIA_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
};

const MAX_ENTRIES = 200;
const TTL_MS = 24 * 60 * 60 * 1000;
const registry = new Map(); // token -> { filePath, mime, size, createdAt }
const byPath = new Map(); // filePath -> token

function pruneExpired() {
  const now = Date.now();
  for (const [tok, rec] of registry.entries()) {
    if (now - rec.createdAt > TTL_MS) {
      registry.delete(tok);
      if (byPath.get(rec.filePath) === tok) byPath.delete(rec.filePath);
    }
  }
  while (registry.size > MAX_ENTRIES) {
    const oldestKey = registry.keys().next().value;
    const old = registry.get(oldestKey);
    registry.delete(oldestKey);
    if (old && byPath.get(old.filePath) === oldestKey) byPath.delete(old.filePath);
  }
}

export function registerLocalMedia(rawPath) {
  let clean = String(rawPath || "").trim();
  if (clean.startsWith("file://")) {
    try {
      clean = decodeURIComponent(clean.replace(/^file:\/\//, ""));
    } catch {
      clean = clean.replace(/^file:\/\//, "");
    }
  }
  if (!clean || !path.isAbsolute(clean)) return null;
  const ext = path.extname(clean).toLowerCase();
  const mime = MEDIA_MIME[ext];
  if (!mime) return null;

  let stat;
  try {
    stat = fs.statSync(clean);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  pruneExpired();
  const existing = byPath.get(clean);
  if (existing && registry.has(existing)) {
    return { token: existing, mime, size: stat.size };
  }

  const token = `${crypto.randomBytes(12).toString("hex")}${ext}`;
  registry.set(token, {
    filePath: clean,
    mime,
    size: stat.size,
    createdAt: Date.now(),
  });
  byPath.set(clean, token);
  return { token, mime, size: stat.size };
}

export function getRegisteredMedia(token) {
  const clean = String(token || "").trim();
  if (!/^[a-f0-9]{24}\.[a-z0-9]{2,5}$/i.test(clean)) return null;
  const rec = registry.get(clean);
  if (!rec) return null;
  if (Date.now() - rec.createdAt > TTL_MS) {
    registry.delete(clean);
    if (byPath.get(rec.filePath) === clean) byPath.delete(rec.filePath);
    return null;
  }
  try {
    const stat = fs.statSync(rec.filePath);
    if (!stat.isFile()) return null;
    return { ...rec, size: stat.size };
  } catch {
    return null;
  }
}

const LOCAL_MEDIA_URL_RE = /(?:\bfile:\/\/|(?<=\]\())(\/[^\s)"'<>]+?\.(?:jpg|jpeg|png|webp|gif|svg|mp4|webm|mov|mp3|wav|ogg|m4a|pdf))/gi;

export function rewriteLocalMediaPaths(text, publicBaseUrl) {
  const raw = String(text || "");
  const base = String(publicBaseUrl || "").trim().replace(/\/+$/, "");
  if (!raw || !base || (!raw.includes("file://") && !raw.includes("](/"))) return raw;
  return raw.replace(LOCAL_MEDIA_URL_RE, (full, filePath) => {
    const reg = registerLocalMedia(filePath);
    if (!reg) return full;
    return `${base}/media/${reg.token}`;
  });
}
