import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

export function parseDotEnv(content) {
  const out = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const line = trimmed.replace(/^export\s+/, "");
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      out[key] = val;
    }
  }
  return out;
}

export function loadDotEnvFile(filePath = path.join(ROOT_DIR, ".env"), targetEnv = process.env) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const parsed = parseDotEnv(fs.readFileSync(filePath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (targetEnv[k] === undefined || targetEnv[k] === "") {
        targetEnv[k] = v;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export const VALID_STRATEGIES = new Set([
  "off",
  "highest-quota",
  "priority",
  "round-robin",
  "least-used",
]);

export const DEFAULT_SETTINGS = Object.freeze({
  routingStrategy: "highest-quota",
  quotaThresholdPct: 5,
  cooldownSeconds: 60,
  maxFailoverAttempts: 3,
  requestTimeoutMs: 180000,
  maxConcurrentPerAccount: 2,
  quotaCacheTtlMs: 120000,
  defaultModel: "gemini-4-hydrogen-medium",
  logPrompts: false,
  publicBaseUrl: "",
});

function parseIntClamped(val, fallback, min, max) {
  const n = Number.parseInt(String(val ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function loadConfig(overrides = {}) {
  if (!overrides.env) {
    loadDotEnvFile(path.join(ROOT_DIR, ".env"), process.env);
  }
  const env = overrides.env || process.env;
  const dataDir = path.resolve(
    overrides.dataDir || env.AGY_ROUTER_DATA_DIR || path.join(ROOT_DIR, "data"),
  );
  const defaultHome = path.resolve(
    overrides.defaultHome || env.AGY_DEFAULT_HOME || env.HOME || os.homedir() || "/root",
  );

  const cfg = {
    version: "1.0.0",
    rootDir: ROOT_DIR,
    publicDir: overrides.publicDir || path.join(ROOT_DIR, "public"),
    host: String(overrides.host ?? env.AGY_ROUTER_HOST ?? "127.0.0.1").trim() || "127.0.0.1",
    port: parseIntClamped(overrides.port ?? env.AGY_ROUTER_PORT, 8094, 1, 65535),
    dataDir,
    profilesDir: path.join(dataDir, "profiles"),
    agyBin: String(overrides.agyBin ?? env.AGY_BIN ?? "/usr/local/bin/agy").trim() || "/usr/local/bin/agy",
    defaultHome,
    adminKey: String(overrides.adminKey ?? env.AGY_ROUTER_ADMIN_KEY ?? "").trim(),
    defaultTimeoutMs: parseIntClamped(
      overrides.defaultTimeoutMs ?? env.AGY_ROUTER_TIMEOUT_MS,
      180000,
      5000,
      900000,
    ),
    maxConcurrentPerAccount: parseIntClamped(
      overrides.maxConcurrentPerAccount ?? env.AGY_ROUTER_MAX_CONCURRENT_PER_ACCOUNT,
      2,
      1,
      20,
    ),
    quotaCacheTtlMs: parseIntClamped(
      overrides.quotaCacheTtlMs ?? env.AGY_ROUTER_QUOTA_TTL_MS,
      120000,
      5000,
      3600000,
    ),
    modelsCacheTtlMs: parseIntClamped(
      overrides.modelsCacheTtlMs ?? env.AGY_ROUTER_MODELS_TTL_MS,
      300000,
      10000,
      3600000,
    ),
    cooldownSeconds: parseIntClamped(
      overrides.cooldownSeconds ?? env.AGY_ROUTER_COOLDOWN_SECONDS,
      60,
      5,
      86400,
    ),
    maxPromptBytes: parseIntClamped(
      overrides.maxPromptBytes ?? env.AGY_ROUTER_MAX_PROMPT_BYTES,
      120000,
      1024,
      125000,
    ),
    singleActiveAccount: overrides.singleActiveAccount !== undefined
      ? Boolean(overrides.singleActiveAccount)
      : env.AGY_ROUTER_SINGLE_ACTIVE !== "0",
  };

  return Object.freeze(cfg);
}

export function normalizeSettings(raw = {}, cfg = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  const baseTimeout = cfg?.defaultTimeoutMs ?? DEFAULT_SETTINGS.requestTimeoutMs;
  const baseConcurrent = cfg?.maxConcurrentPerAccount ?? DEFAULT_SETTINGS.maxConcurrentPerAccount;
  const baseQuotaTtl = cfg?.quotaCacheTtlMs ?? DEFAULT_SETTINGS.quotaCacheTtlMs;
  const baseCooldown = cfg?.cooldownSeconds ?? DEFAULT_SETTINGS.cooldownSeconds;

  const strategy = VALID_STRATEGIES.has(String(src.routingStrategy || ""))
    ? String(src.routingStrategy)
    : DEFAULT_SETTINGS.routingStrategy;

  const rawModel = String(src.defaultModel ?? DEFAULT_SETTINGS.defaultModel).trim();
  const defaultModel = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(rawModel)
    ? rawModel
    : DEFAULT_SETTINGS.defaultModel;

  return {
    routingStrategy: strategy,
    quotaThresholdPct: parseIntClamped(
      src.quotaThresholdPct,
      DEFAULT_SETTINGS.quotaThresholdPct,
      0,
      99,
    ),
    cooldownSeconds: parseIntClamped(src.cooldownSeconds, baseCooldown, 5, 86400),
    maxFailoverAttempts: parseIntClamped(
      src.maxFailoverAttempts,
      DEFAULT_SETTINGS.maxFailoverAttempts,
      1,
      10,
    ),
    requestTimeoutMs: parseIntClamped(src.requestTimeoutMs, baseTimeout, 5000, 900000),
    maxConcurrentPerAccount: parseIntClamped(
      src.maxConcurrentPerAccount,
      baseConcurrent,
      1,
      20,
    ),
    quotaCacheTtlMs: parseIntClamped(src.quotaCacheTtlMs, baseQuotaTtl, 5000, 3600000),
    defaultModel,
    logPrompts: src.logPrompts === true,
    publicBaseUrl: normalizeBaseUrl(src.publicBaseUrl),
  };
}
