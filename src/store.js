import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STORE_FILES = Object.freeze({
  accounts: "accounts.json",
  keys: "keys.json",
  stats: "stats.json",
  logs: "logs.json",
  settings: "settings.json",
  quotaCache: "quota-cache.json",
});

const SENSITIVE_FILES = new Set([
  STORE_FILES.accounts,
  STORE_FILES.keys,
  STORE_FILES.settings,
  "admin-token.json",
]);

function cloneValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof structuredClone === "function") return structuredClone(val);
  return JSON.parse(JSON.stringify(val));
}

export function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpName = `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  let fd;
  try {
    fd = fs.openSync(tmpPath, "w", mode);
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // Ignore fsync unsupported errors on virtual filesystems.
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Best-effort permission hardening.
    }
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function readJsonSafe(filePath, fallback, opts = {}) {
  const backupCorrupt = opts.backupCorrupt !== false;
  if (!fs.existsSync(filePath)) return cloneValue(fallback);
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return cloneValue(fallback);
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? cloneValue(fallback) : parsed;
  } catch (err) {
    if (backupCorrupt) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = `${filePath}.corrupt.${stamp}`;
      try {
        fs.renameSync(filePath, backupPath);
        try { fs.chmodSync(backupPath, 0o600); } catch {}
        console.error(`[store] Corrupted JSON in ${filePath}; moved to ${backupPath}: ${err.message}`);
      } catch (bakErr) {
        console.error(`[store] Corrupted JSON in ${filePath}; backup failed: ${bakErr.message}`);
      }
    }
    return cloneValue(fallback);
  }
}

export function createStore(dataDir) {
  const absDir = path.resolve(dataDir);

  function ensureDir(subDir = "") {
    const target = subDir ? path.join(absDir, subDir) : absDir;
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(target, 0o700);
    } catch {}
    return target;
  }

  function filePath(name) {
    const clean = path.basename(String(name || ""));
    if (!clean || clean === "." || clean === "..") {
      throw new Error(`Invalid store filename: ${name}`);
    }
    return path.join(absDir, clean);
  }

  function readJson(name, fallback = {}) {
    ensureDir();
    return readJsonSafe(filePath(name), fallback, { backupCorrupt: true });
  }

  function writeJson(name, data, mode) {
    ensureDir();
    const resolvedMode = typeof mode === "number"
      ? mode
      : (SENSITIVE_FILES.has(name) ? 0o600 : 0o600);
    const payload = JSON.stringify(data, null, 2) + "\n";
    atomicWriteFile(filePath(name), payload, resolvedMode);
    return data;
  }

  function updateJson(name, fallback, updater, mode) {
    const current = readJson(name, fallback);
    const next = updater(current);
    writeJson(name, next === undefined ? current : next, mode);
    return next === undefined ? current : next;
  }

  return {
    dataDir: absDir,
    ensureDir,
    filePath,
    readJson,
    writeJson,
    updateJson,
    readSettings: (fallback = {}) => readJson(STORE_FILES.settings, fallback),
    writeSettings: (data) => writeJson(STORE_FILES.settings, data, 0o600),
    readAccounts: (fallback = { accounts: [] }) => readJson(STORE_FILES.accounts, fallback),
    writeAccounts: (data) => writeJson(STORE_FILES.accounts, data, 0o600),
    readKeys: (fallback = { keys: [] }) => readJson(STORE_FILES.keys, fallback),
    writeKeys: (data) => writeJson(STORE_FILES.keys, data, 0o600),
    readStats: (fallback = {}) => readJson(STORE_FILES.stats, fallback),
    writeStats: (data) => writeJson(STORE_FILES.stats, data, 0o600),
    readLogs: (fallback = { logs: [] }) => readJson(STORE_FILES.logs, fallback),
    writeLogs: (data) => writeJson(STORE_FILES.logs, data, 0o600),
    readQuotaCache: (fallback = { entries: {} }) => readJson(STORE_FILES.quotaCache, fallback),
    writeQuotaCache: (data) => writeJson(STORE_FILES.quotaCache, data, 0o600),
  };
}
