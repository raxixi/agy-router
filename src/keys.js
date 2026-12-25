import crypto from "node:crypto";
import { STORE_FILES } from "./store.js";

const KEY_PREFIX = "agyr-";
const RATE_WINDOW_MS = 60_000;

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function hashApiKey(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey || ""), "utf8").digest("hex");
}

function timingSafeHexEqual(a, b) {
  const ha = String(a || "");
  const hb = String(b || "");
  if (ha.length !== 64 || hb.length !== 64) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(ha, "hex"), Buffer.from(hb, "hex"));
  } catch {
    return false;
  }
}

function normalizeStringArray(val) {
  if (!Array.isArray(val)) return [];
  return [...new Set(val.map((v) => String(v || "").trim()).filter(Boolean))];
}

function normalizeLimit(val, fallback = 0) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number.parseInt(String(val), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function modelMatches(allowedList, model) {
  if (!allowedList.length || !model) return true;
  const target = String(model).trim().toLowerCase().replace(/^(?:agy-router|agy)\//, "");
  for (const patRaw of allowedList) {
    const pat = String(patRaw).trim().toLowerCase().replace(/^(?:agy-router|agy)\//, "");
    if (!pat || pat === "*") return true;
    if (pat === target) return true;
    if (pat.endsWith("*") && target.startsWith(pat.slice(0, -1))) return true;
  }
  return false;
}

function ensureUsage(usage, now = Date.now()) {
  const today = todayKey(now);
  const u = usage && typeof usage === "object" ? usage : {};
  const storedDate = String(u.todayDate || "");
  return {
    requests: Math.max(0, Number(u.requests || 0)),
    errors: Math.max(0, Number(u.errors || 0)),
    inputTokens: Math.max(0, Number(u.inputTokens || 0)),
    outputTokens: Math.max(0, Number(u.outputTokens || 0)),
    totalTokens: Math.max(0, Number(u.totalTokens || 0)),
    todayTokens: storedDate === today ? Math.max(0, Number(u.todayTokens || 0)) : 0,
    todayDate: today,
  };
}

export function sanitizeKey(record) {
  if (!record) return null;
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    last4: record.last4,
    enabled: record.enabled !== false,
    createdAt: record.createdAt || null,
    lastUsedAt: record.lastUsedAt || null,
    allowedModels: Array.isArray(record.allowedModels) ? record.allowedModels : [],
    allowedAccountIds: Array.isArray(record.allowedAccountIds) ? record.allowedAccountIds : [],
    rpmLimit: Math.max(0, Number(record.rpmLimit || 0)),
    dailyTokenLimit: Math.max(0, Number(record.dailyTokenLimit || 0)),
    usage: ensureUsage(record.usage),
  };
}

export function createKeyManager(store) {
  const rpmWindows = new Map(); // keyId -> number[] timestamps

  function readDb() {
    const db = store.readKeys({ keys: [] });
    return Array.isArray(db.keys) ? db : { keys: [] };
  }

  function writeDb(db) {
    store.writeKeys(db);
  }

  function pruneWindow(keyId, now = Date.now()) {
    const list = rpmWindows.get(keyId);
    if (!list || !list.length) return [];
    const cutoff = now - RATE_WINDOW_MS;
    const kept = list.filter((ts) => ts > cutoff);
    if (kept.length) rpmWindows.set(keyId, kept);
    else rpmWindows.delete(keyId);
    return kept;
  }

  function listKeys() {
    return readDb().keys.map(sanitizeKey);
  }

  function getKey(id) {
    const rec = readDb().keys.find((k) => k.id === id);
    return sanitizeKey(rec);
  }

  function createKey(input = {}) {
    const name = String(input.name || "").trim().slice(0, 80) || "API Key";
    const secret = `${KEY_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
    const record = {
      id: `key_${crypto.randomBytes(6).toString("hex")}`,
      name,
      prefix: secret.slice(0, 9),
      last4: secret.slice(-4),
      hash: hashApiKey(secret),
      enabled: input.enabled !== false,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      allowedModels: normalizeStringArray(input.allowedModels),
      allowedAccountIds: normalizeStringArray(input.allowedAccountIds),
      rpmLimit: normalizeLimit(input.rpmLimit, 0),
      dailyTokenLimit: normalizeLimit(input.dailyTokenLimit, 0),
      usage: ensureUsage({}),
    };
    const db = readDb();
    db.keys.push(record);
    writeDb(db);
    return {
      key: sanitizeKey(record),
      secret,
      warning: "Simpan API key ini sekarang. Plaintext key hanya ditampilkan satu kali dan tidak bisa dilihat lagi.",
    };
  }

  function updateKey(id, patch = {}) {
    const db = readDb();
    const rec = db.keys.find((k) => k.id === id);
    if (!rec) return null;
    if (patch.name !== undefined) {
      const n = String(patch.name || "").trim().slice(0, 80);
      if (n) rec.name = n;
    }
    if (typeof patch.enabled === "boolean") rec.enabled = patch.enabled;
    if (patch.allowedModels !== undefined) rec.allowedModels = normalizeStringArray(patch.allowedModels);
    if (patch.allowedAccountIds !== undefined) rec.allowedAccountIds = normalizeStringArray(patch.allowedAccountIds);
    if (patch.rpmLimit !== undefined) rec.rpmLimit = normalizeLimit(patch.rpmLimit, rec.rpmLimit || 0);
    if (patch.dailyTokenLimit !== undefined) rec.dailyTokenLimit = normalizeLimit(patch.dailyTokenLimit, rec.dailyTokenLimit || 0);
    rec.usage = ensureUsage(rec.usage);
    writeDb(db);
    return sanitizeKey(rec);
  }

  function deleteKey(id) {
    const db = readDb();
    const idx = db.keys.findIndex((k) => k.id === id);
    if (idx < 0) return false;
    db.keys.splice(idx, 1);
    rpmWindows.delete(id);
    writeDb(db);
    return true;
  }

  function verifyKey(rawKey, model = "", opts = {}) {
    const candidate = String(rawKey || "").trim();
    if (!candidate) {
      return { ok: false, status: 401, type: "authentication_error", code: "missing_api_key", error: "Missing API key." };
    }
    const candidateHash = hashApiKey(candidate);
    const db = readDb();

    // Compare against every stored hash to avoid early-exit timing leaks.
    let matched = null;
    for (const rec of db.keys) {
      if (timingSafeHexEqual(candidateHash, rec.hash)) {
        matched = rec;
      }
    }

    if (!matched) {
      return { ok: false, status: 401, type: "authentication_error", code: "invalid_api_key", error: "Invalid API key." };
    }
    if (matched.enabled === false) {
      return { ok: false, status: 403, type: "permission_error", code: "key_disabled", error: "API key is disabled." };
    }
    if (model && !modelMatches(matched.allowedModels || [], model)) {
      return {
        ok: false,
        status: 403,
        type: "permission_error",
        code: "model_not_allowed",
        error: `Model '${model}' is not allowed for this API key.`,
      };
    }

    const now = Date.now();
    const usage = ensureUsage(matched.usage, now);
    const dailyLimit = Math.max(0, Number(matched.dailyTokenLimit || 0));
    if (opts.checkDailyLimit !== false && dailyLimit > 0 && usage.todayTokens >= dailyLimit) {
      return {
        ok: false,
        status: 429,
        type: "rate_limit_error",
        code: "daily_token_limit_exceeded",
        error: `Daily token limit reached (${usage.todayTokens}/${dailyLimit}).`,
      };
    }

    const rpmLimit = Math.max(0, Number(matched.rpmLimit || 0));
    if (opts.consumeRateLimit !== false && rpmLimit > 0) {
      const recent = pruneWindow(matched.id, now);
      if (recent.length >= rpmLimit) {
        const retryAfterSec = Math.max(1, Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000));
        return {
          ok: false,
          status: 429,
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          retryAfterSec,
          error: `Rate limit exceeded (${rpmLimit} requests/min). Retry in ${retryAfterSec}s.`,
        };
      }
      recent.push(now);
      rpmWindows.set(matched.id, recent);
    }

    return {
      ok: true,
      key: sanitizeKey(matched),
      keyRecord: {
        id: matched.id,
        name: matched.name,
        prefix: matched.prefix,
        last4: matched.last4,
        allowedModels: Array.isArray(matched.allowedModels) ? [...matched.allowedModels] : [],
        allowedAccountIds: Array.isArray(matched.allowedAccountIds) ? [...matched.allowedAccountIds] : [],
      },
    };
  }

  function recordKeyUsage(id, stats = {}) {
    if (!id) return null;
    const db = readDb();
    const rec = db.keys.find((k) => k.id === id);
    if (!rec) return null;
    const now = Date.now();
    const u = ensureUsage(rec.usage, now);
    const inTok = Math.max(0, Number(stats.inputTokens || 0));
    const outTok = Math.max(0, Number(stats.outputTokens || 0));
    const totTok = Math.max(inTok + outTok, Number(stats.totalTokens || 0));
    u.requests += 1;
    if (stats.ok === false) u.errors += 1;
    u.inputTokens += inTok;
    u.outputTokens += outTok;
    u.totalTokens += totTok;
    u.todayTokens += totTok;
    rec.usage = u;
    rec.lastUsedAt = new Date(now).toISOString();
    writeDb(db);
    return sanitizeKey(rec);
  }

  function resetAllUsage() {
    const db = readDb();
    for (const rec of db.keys) {
      rec.usage = ensureUsage({});
    }
    writeDb(db);
    return { ok: true, count: db.keys.length };
  }

  function getActiveCount() {
    return readDb().keys.filter((k) => k.enabled !== false).length;
  }

  return {
    storeFile: STORE_FILES.keys,
    listKeys,
    getKey,
    createKey,
    updateKey,
    deleteKey,
    verifyKey,
    recordKeyUsage,
    resetAllUsage,
    getActiveCount,
  };
}
