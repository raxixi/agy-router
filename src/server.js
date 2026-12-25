import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  handleOpenAiListModels,
  handleOpenAiChatCompletions,
  sendOpenAiError
} from "./openai.js";
import {
  handleAnthropicMessages,
  sendAnthropicError
} from "./anthropic.js";

import { loadConfig } from "./config.js";
import { createRouterEngine } from "./router-engine.js";
import { createQuickTunnelManager } from "./quick-tunnel.js";
import { getRegisteredMedia, rewriteLocalMediaPaths } from "./media-store.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");

const ROUTER_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    return String(pkg.version || "1.0.0");
  } catch {
    return "1.0.0";
  }
})();

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
};

const MAX_INFERENCE_BODY_BYTES = (() => {
  const mb = Number.parseInt(String(process.env.AGY_ROUTER_MAX_BODY_MB || "32"), 10);
  const clamped = Number.isFinite(mb) ? Math.max(1, Math.min(128, mb)) : 32;
  return clamped * 1024 * 1024;
})();

function safeDecodeUri(raw) {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return { ok: false, value: "" };
  }
}

function runGit(args, timeout = 15000) {
  return spawnSync("git", ["-C", PROJECT_ROOT, ...args], {
    encoding: "utf8",
    timeout,
  });
}

function checkRouterUpdate() {
  const headRes = runGit(["rev-parse", "--short", "HEAD"]);
  const currentCommit = headRes.status === 0 ? headRes.stdout.trim() : "";
  const dirtyRes = runGit(["status", "--porcelain"]);
  const dirty = dirtyRes.status === 0 && dirtyRes.stdout.trim().length > 0;
  const fetchRes = runGit(["fetch", "--quiet", "origin", "main"], 20000);
  if (fetchRes.status !== 0) {
    return {
      ok: false,
      currentVersion: ROUTER_VERSION,
      currentCommit,
      dirty,
      behind: 0,
      hasUpdate: false,
      error: (fetchRes.stderr || fetchRes.error?.message || "Gagal mengecek update dari GitHub.").trim(),
    };
  }
  const countRes = runGit(["rev-list", "--count", "HEAD..origin/main"]);
  const behind = countRes.status === 0 ? Number.parseInt(countRes.stdout.trim(), 10) || 0 : 0;
  const logRes = behind > 0 ? runGit(["log", "--oneline", "-n", "5", "HEAD..origin/main"]) : { status: 0, stdout: "" };
  const commits = logRes.status === 0 ? logRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  const latestRes = runGit(["rev-parse", "--short", "origin/main"]);
  const latestCommit = latestRes.status === 0 ? latestRes.stdout.trim() : "";
  return {
    ok: true,
    currentVersion: ROUTER_VERSION,
    currentCommit,
    latestCommit,
    dirty,
    behind,
    hasUpdate: behind > 0,
    commits,
  };
}

function applyRouterUpdate() {
  const before = checkRouterUpdate();
  if (!before.ok) return { ...before, updated: false };
  if (before.dirty) {
    return {
      ...before,
      ok: false,
      updated: false,
      error: "Working tree memiliki perubahan lokal yang belum di-commit. Commit atau stash dulu sebelum update.",
    };
  }
  if (!before.hasUpdate) {
    return { ...before, updated: false, message: "Sudah versi terbaru." };
  }
  const pullRes = runGit(["pull", "--ff-only", "origin", "main"], 30000);
  if (pullRes.status !== 0) {
    return {
      ok: false,
      updated: false,
      currentVersion: ROUTER_VERSION,
      error: (pullRes.stderr || pullRes.stdout || "git pull --ff-only gagal.").trim(),
    };
  }
  const afterCommit = runGit(["rev-parse", "--short", "HEAD"]).stdout.trim();
  return {
    ok: true,
    updated: true,
    restarting: true,
    currentVersion: ROUTER_VERSION,
    previousCommit: before.currentCommit,
    currentCommit: afterCommit,
    commits: before.commits,
  };
}

const SID_COOKIE_NAME = "agyr_admin_sid";
const SID_MAX_AGE_SEC = 7 * 24 * 3600;
const SID_MAX_AGE_MS = SID_MAX_AGE_SEC * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length === 0 || bb.length === 0 || ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = String(req?.headers?.cookie || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isLoopbackIp(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase();
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isProxiedNonLoopback(req) {
  const headers = req?.headers || {};
  const candidates = [];
  if (headers["cf-connecting-ip"]) candidates.push(String(headers["cf-connecting-ip"]));
  if (headers["x-real-ip"]) candidates.push(String(headers["x-real-ip"]));
  if (headers["x-forwarded-for"]) {
    candidates.push(...String(headers["x-forwarded-for"]).split(","));
  }
  for (const raw of candidates) {
    const ip = raw.trim();
    if (ip && !isLoopbackIp(ip)) return true;
  }
  return false;
}

function isHttpsReq(req) {
  if (req?.socket?.encrypted) return true;
  const xfProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return xfProto === "https";
}

function getClientIp(req) {
  const cf = String(req?.headers?.["cf-connecting-ip"] || "").trim();
  const xff = String(req?.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  const xr = String(req?.headers?.["x-real-ip"] || "").trim();
  return cf || xff || xr || String(req?.socket?.remoteAddress || "unknown");
}

function isSameOriginReq(req) {
  const origin = req?.headers?.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    if (!originHost) return false;
    return originHost === reqHost || (Boolean(fwdHost) && originHost === fwdHost);
  } catch {
    return false;
  }
}

function extractBearerToken(req) {
  const auth = String(req?.headers?.authorization || "").trim();
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, "").trim();
  }
  return "";
}

function extractAdminKey(req) {
  const headerKey = String(req?.headers?.["x-admin-key"] || "").trim();
  if (headerKey) return headerKey;
  return extractBearerToken(req);
}

function extractClientApiKey(req) {
  const bearer = extractBearerToken(req);
  if (bearer) return bearer;
  return String(req?.headers?.["x-api-key"] || "").trim();
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readJsonBodyStrict(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish({ ok: false, status: 413, error: "Request body too large." });
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return finish({ ok: true, value: {} });
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return finish({ ok: true, value: {} });
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return finish({ ok: false, status: 400, error: "JSON body must be an object." });
        }
        finish({ ok: true, value: parsed });
      } catch {
        finish({ ok: false, status: 400, error: "Malformed JSON body." });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "Failed to read request body." }));
    req.on("aborted", () => finish({ ok: false, status: 499, error: "Request aborted." }));
  });
}

function ensureLocalAdminToken(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, ".admin-token");
  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, "utf8").trim();
      if (existing.length >= 24) return { token: existing, path: tokenPath, created: false };
    }
  } catch {}
  const token = crypto.randomBytes(24).toString("base64url");
  const tmp = path.join(dataDir, `.admin-token.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, tokenPath);
    fs.chmodSync(tokenPath, 0o600);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return { token, path: tokenPath, created: true };
}

function normalizeBaseUrl(raw, fallback) {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    const cleanPath = u.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    return `${u.origin}${cleanPath}`;
  } catch {
    return fallback;
  }
}

function deriveBaseUrl(req, config, settings) {
  const configured = settings?.publicBaseUrl || config?.publicBaseUrl || process.env.AGY_ROUTER_PUBLIC_URL || "";
  if (configured) return normalizeBaseUrl(configured, `http://${config.host}:${config.port}`);
  const xfProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = xfProto === "https" || req?.socket?.encrypted ? "https" : "http";
  const rawHost = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "").split(",")[0].trim();
  if (rawHost && /^[a-zA-Z0-9.:[\]-]+$/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  const displayHost = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
  return `http://${displayHost}:${config.port}`;
}

function buildSnippets(baseUrl, defaultModel) {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const openaiBaseUrl = `${root}/v1`;
  const anthropicEndpoint = `${root}/v1/messages`;
  const model = defaultModel || "gemini-4-hydrogen-medium";
  const keyPlaceholder = "agyr-YOUR_API_KEY";

  return {
    baseUrl: root,
    openaiBaseUrl,
    anthropicEndpoint,
    defaultModel: model,
    snippets: {
      curlOpenai: [
        `curl ${openaiBaseUrl}/chat/completions \\`,
        `  -H "Authorization: Bearer ${keyPlaceholder}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{`,
        `    "model": "${model}",`,
        `    "messages": [{"role": "user", "content": "Halo dari AGY Router!"}],`,
        `    "stream": true`,
        `  }'`
      ].join("\n"),
      curlAnthropic: [
        `curl ${anthropicEndpoint} \\`,
        `  -H "x-api-key: ${keyPlaceholder}" \\`,
        `  -H "anthropic-version: 2023-06-01" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{`,
        `    "model": "${model}",`,
        `    "max_tokens": 1024,`,
        `    "messages": [{"role": "user", "content": "Halo dari Anthropic API!"}]`,
        `  }'`
      ].join("\n"),
      pythonOpenai: [
        `from openai import OpenAI`,
        ``,
        `client = OpenAI(`,
        `    base_url="${openaiBaseUrl}",`,
        `    api_key="${keyPlaceholder}",`,
        `)`,
        ``,
        `resp = client.chat.completions.create(`,
        `    model="${model}",`,
        `    messages=[{"role": "user", "content": "Halo!"}],`,
        `)`,
        `print(resp.choices[0].message.content)`
      ].join("\n"),
      nodeOpenai: [
        `import OpenAI from "openai";`,
        ``,
        `const client = new OpenAI({`,
        `  baseURL: "${openaiBaseUrl}",`,
        `  apiKey: "${keyPlaceholder}",`,
        `});`,
        ``,
        `const resp = await client.chat.completions.create({`,
        `  model: "${model}",`,
        `  messages: [{ role: "user", content: "Halo!" }],`,
        `});`,
        `console.log(resp.choices[0].message.content);`
      ].join("\n"),
      customClient: [
        `Provider Type : OpenAI Compatible`,
        `Base URL      : ${openaiBaseUrl}`,
        `Anthropic URL : ${anthropicEndpoint}`,
        `API Key       : ${keyPlaceholder}`,
        `Model         : ${model}`
      ].join("\n"),
      r4xassist: [
        `1. Buka R4xAssist -> Pengaturan Provider -> Custom (OpenAI Compatible)`,
        `2. Base URL : ${openaiBaseUrl}`,
        `3. API Key  : ${keyPlaceholder}`,
        `4. Ambil daftar model, lalu pilih "${model}"`,
        `5. Simpan dan mulai chat`
      ].join("\n")
    }
  };
}

function serveStaticFile(req, res, publicDir) {
  const rawUrl = String(req.url || "/").split("?")[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Bad request");
  }

  // Strictly reject null bytes, backslashes, or parent-directory traversal attempts
  if (decoded.includes("\0") || decoded.includes("\\")) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Bad request");
  }
  const segments = decoded.split("/");
  if (segments.some((seg) => seg === "..")) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Forbidden");
  }

  let realPublicDir;
  try {
    realPublicDir = fs.realpathSync(publicDir);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Not found");
  }

  let relPath = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (relPath.endsWith("/")) relPath += "index.html";
  const candidate = path.resolve(realPublicDir, relPath);
  if (candidate !== realPublicDir && !candidate.startsWith(realPublicDir + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Forbidden");
  }

  let target = candidate;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // Only fall back to SPA index.html for extension-less navigation routes
    if (path.extname(relPath) === "" && !relPath.startsWith("api/") && !relPath.startsWith("v1/")) {
      target = path.join(realPublicDir, "index.html");
    } else {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      return res.end("Not found");
    }
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Not found");
  }
  if (realTarget !== realPublicDir && !realTarget.startsWith(realPublicDir + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    return res.end("Forbidden");
  }

  const ext = path.extname(realTarget).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const cacheControl = ext === ".html" || ext === ".js" || ext === ".css"
    ? "no-store, no-cache, must-revalidate"
    : "public, max-age=3600";

  try {
    const stat = fs.statSync(realTarget);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": cacheControl,
      ...SECURITY_HEADERS
    });
    if (req.method === "HEAD") return res.end();
    const stream = fs.createReadStream(realTarget);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      }
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    res.end("Internal server error");
  }
}

function buildCoreAdapter({ config, engine }) {
  const normalizeEngineUsage = (raw) => {
    if (!raw || typeof raw !== "object") return undefined;
    const inputTokens = Number(raw.input_tokens ?? raw.inputTokens ?? raw.prompt_tokens ?? 0);
    const outputTokens = Number(raw.output_tokens ?? raw.outputTokens ?? raw.completion_tokens ?? 0);
    const thinkingTokens = Number(raw.thinking_tokens ?? raw.thinkingTokens ?? 0);
    const cacheTokens = Number(raw.cache_read_tokens ?? raw.cacheTokens ?? 0);
    const totalTokens = Number(raw.total_tokens ?? raw.totalTokens ?? (inputTokens + outputTokens));
    return { inputTokens, outputTokens, thinkingTokens, cacheTokens, totalTokens };
  };

  return {
    engine,
    getDefaultModel: () => engine.getSettings().defaultModel || "gemini-4-hydrogen-medium",
    verifyKey: (rawKey, model = "", opts = {}) => engine.keys.verifyKey(rawKey, model, opts),
    listModels: (opts = {}) => engine.listModels(opts),
    listModelsAdmin: async ({ force = false } = {}) => {
      const res = await engine.listModels({ force });
      return {
        ok: res.ok === true,
        updatedAt: res.updatedAt || null,
        models: Array.isArray(res.models) ? res.models : [],
        ...(res.error ? { error: res.error } : {})
      };
    },
    runInference: async ({ protocol, requestId, model, systemPrompt, messages, stream, stop, keyInfo, signal, onMeta, onDelta, onThinking }) => {
      const em = engine.routeRequest({
        protocol,
        requestId,
        model,
        system: systemPrompt,
        messages,
        stop,
        stream,
        keyInfo,
        signal
      });
      em.on("attempt", (ev) => {
        if (typeof onMeta === "function") {
          onMeta({ accountId: ev?.accountId, accountLabel: ev?.label, failover: (ev?.attempt || 1) > 1 });
        }
      });
      em.on("thinking", (ev) => {
        if (typeof onThinking === "function" && ev?.text) {
          onThinking(ev.text);
        }
      });
      em.on("delta", (ev) => {
        if (typeof onDelta === "function" && ev?.text) {
          onDelta(ev.text);
        }
      });
      // Prevent unhandled EventEmitter error exception; error is handled via completion promise.
      em.on("error", () => {});

      const res = await em.completion;
      if (!res?.ok) {
        const err = new Error(res?.error || "AGY inference failed.");
        err.status = Number(res?.status || 502);
        err.statusCode = err.status;
        err.code = res?.code || "upstream_error";
        throw err;
      }

      return {
        text: res.text || "",
        thinking: res.thinking || "",
        model: res.model || model,
        accountId: res.accountId || "",
        accountLabel: res.accountLabel || "",
        failover: res.failover === true,
        attempts: res.attempts || 1,
        finishReason: res.finishReason || "stop",
        usage: normalizeEngineUsage(res.usage),
        meta: {
          model: res.model || model,
          accountId: res.accountId || "",
          accountLabel: res.accountLabel || "",
          failover: res.failover === true
        }
      };
    },
    getOverview: async ({ req, startedAt, bootId, version, auth }) => {
      const [agyVersion, quotasData] = await Promise.all([
        engine.getAgyVersion(),
        engine.quota.getQuotas({ cacheOnly: true })
      ]);
      const settings = engine.getSettings();
      const routing = engine.getRoutingOverview();
      const stats24 = engine.stats.getStats("24h");
      const baseUrl = deriveBaseUrl(req, config, settings);
      const quotaItems = Array.isArray(quotasData?.accounts) ? quotasData.accounts : [];
      return {
        ok: true,
        version,
        bootId,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        host: config.host,
        port: config.port,
        baseUrl,
        agyVersion,
        routingStrategy: settings.routingStrategy,
        auth: {
          authRequired: auth.authRequired,
          authMode: auth.authMode,
          warning: auth.warning
        },
        accounts: routing,
        quotas: {
          updatedAt: quotasData?.updatedAt || null,
          avgPercent: quotasData?.summary?.avgPercent ?? null,
          minPercent: quotasData?.summary?.minPercent ?? null,
          accountsWithData: quotasData?.summary?.accountsWithData ?? 0,
          items: quotaItems
        },
        stats: {
          range: "24h",
          totalRequests: stats24.summary.totalRequests,
          successRequests: stats24.summary.successRequests,
          errorRequests: stats24.summary.errorRequests,
          inputTokens: stats24.summary.inputTokens,
          outputTokens: stats24.summary.outputTokens,
          totalTokens: stats24.summary.totalTokens,
          avgLatencyMs: stats24.summary.avgLatencyMs,
          p95LatencyMs: stats24.summary.p95LatencyMs,
          activeKeys: engine.keys.getActiveCount()
        },
        recentLogs: (stats24.recent || []).slice(0, 10)
      };
    },
    getQuotas: async ({ force = false, accountId = "", cacheOnly = false, includeDisabled = false } = {}) => {
      return engine.quota.getQuotas({
        force,
        accountId: accountId || undefined,
        cacheOnly,
        includeDisabled,
      });
    },
    getStats: (range = "24h") => engine.stats.getStats(range),
    getLogs: (filters = {}) => engine.stats.getLogs(filters),
    resetStats: () => engine.stats.resetStats(),
    listKeys: () => ({ ok: true, keys: engine.keys.listKeys() }),
    createKey: (body = {}) => {
      const created = engine.keys.createKey(body);
      return { ok: true, ...created };
    },
    updateKey: (id, patch = {}) => {
      const updated = engine.keys.updateKey(id, patch);
      if (!updated) {
        const err = new Error("API key tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      return { ok: true, key: updated };
    },
    deleteKey: (id) => {
      const ok = engine.keys.deleteKey(id);
      if (!ok) {
        const err = new Error("API key tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      return { ok: true, deletedId: id };
    },
    listAccounts: () => ({
      ok: true,
      accounts: engine.accounts.listAccounts((id) => engine.quota.getAccountQuotaCached(id))
    }),
    createAccount: (body = {}) => {
      const created = engine.accounts.createAccount(body);
      return { ok: true, ...created };
    },
    updateAccount: (id, patch = {}) => {
      const updated = engine.accounts.updateAccount(id, patch);
      if (!updated) {
        const err = new Error("Akun tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      const disabledIds = Array.isArray(updated.disabledIds) ? updated.disabledIds : [];
      delete updated.disabledIds;
      return {
        ok: true,
        account: updated,
        disabledIds,
        accounts: engine.accounts.listAccounts((accId) => engine.quota.getAccountQuotaCached(accId)),
      };
    },
    deleteAccount: (id) => {
      engine.accounts.cancelLogin?.(id);
      const ok = engine.accounts.deleteAccount(id);
      if (!ok) {
        const err = new Error("Akun tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      engine.quota.clearCache(id);
      return { ok: true, deletedId: id };
    },
    startAccountLogin: (id) => engine.accounts.startLogin(id),
    completeAccountLogin: (id, code) => engine.accounts.completeLogin(id, code),
    cancelAccountLogin: (id) => engine.accounts.cancelLogin(id),
    testAccount: async (id) => {
      const result = await engine.testAccount(id);
      if (!result?.ok && result?.status === 404) {
        const err = new Error(result.error || "Akun tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      return result;
    },
    getSettings: () => ({ ok: true, settings: engine.getSettings() }),
    updateSettings: (patch = {}) => ({ ok: true, settings: engine.updateSettings(patch) })
  };
}

export function createRouterServer(customConfig = null, customDeps = null) {
  const config = customConfig || loadConfig();
  const engine = customDeps?.engine || createRouterEngine({ config, ...(customDeps || {}) });
  const core = buildCoreAdapter({ config, engine });
  const publicDir = config.publicDir || PUBLIC_DIR;
  const quickTunnel = createQuickTunnelManager({ port: config.port, host: config.host });
  const bootId = crypto.randomBytes(6).toString("hex");
  const startedAt = Date.now();
  const envAdminKey = String(config.adminKey || process.env.AGY_ROUTER_ADMIN_KEY || "").trim();
  const localTokenInfo = envAdminKey ? null : ensureLocalAdminToken(config.dataDir);
  const effectiveAdminKey = envAdminKey || localTokenInfo.token;
  const sessionSecret = crypto.createHmac("sha256", effectiveAdminKey).update("agyr-admin-sid-v1").digest();
  const revokedSids = new Map();
  const loginFailures = new Map();

  const makeSid = () => {
    const exp = Date.now() + SID_MAX_AGE_MS;
    const nonce = crypto.randomBytes(12).toString("base64url");
    const body = `${exp}.${nonce}`;
    const sig = crypto.createHmac("sha256", sessionSecret).update(body).digest("base64url");
    return `${body}.${sig}`;
  };

  const verifySid = (token) => {
    if (!token || typeof token !== "string") return false;
    if (revokedSids.has(token)) {
      if (revokedSids.get(token) > Date.now()) return false;
      revokedSids.delete(token);
    }
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac("sha256", sessionSecret).update(`${expStr}.${nonce}`).digest("base64url");
    return safeEqualStr(sig, expected);
  };

  const checkLoginRateLimit = (ip) => {
    const now = Date.now();
    const entry = loginFailures.get(ip);
    if (!entry) return { limited: false, retryAfterSec: 0 };
    if (now > entry.resetAt) {
      loginFailures.delete(ip);
      return { limited: false, retryAfterSec: 0 };
    }
    if (entry.count >= LOGIN_MAX_FAILS) {
      return { limited: true, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { limited: false, retryAfterSec: 0 };
  };

  const recordLoginFailure = (ip) => {
    const now = Date.now();
    const entry = loginFailures.get(ip);
    if (!entry || now > entry.resetAt) {
      loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  };

  const getAuthContext = (req) => {
    const isLoopback = isLoopbackIp(req?.socket?.remoteAddress);
    const isProxied = isProxiedNonLoopback(req);
    const headerKey = extractAdminKey(req);
    const hasValidHeader = Boolean(headerKey && safeEqualStr(headerKey, effectiveAdminKey));
    const cookies = parseCookies(req);
    const hasValidCookie = verifySid(cookies[SID_COOKIE_NAME]);

    if (envAdminKey) {
      return {
        authRequired: true,
        authMode: "env",
        authenticated: hasValidHeader || hasValidCookie,
        usedHeader: hasValidHeader,
        isLoopback,
        isProxied,
        warning: ""
      };
    }

    if (isLoopback && !isProxied) {
      return {
        authRequired: false,
        authMode: "loopback",
        authenticated: true,
        usedHeader: hasValidHeader,
        isLoopback,
        isProxied,
        warning: "Mode lokal aktif (hanya loopback). Set AGY_ROUTER_ADMIN_KEY sebelum diekspos ke LAN atau reverse proxy."
      };
    }

    return {
      authRequired: true,
      authMode: "token",
      authenticated: hasValidHeader || hasValidCookie,
      usedHeader: hasValidHeader,
      isLoopback,
      isProxied,
      warning: "Akses non-loopback/proxy terdeteksi. Autentikasi wajib menggunakan AGY_ROUTER_ADMIN_KEY atau token lokal di dataDir/.admin-token."
    };
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid request URL." });
    }
    const pathname = url.pathname;
    const method = String(req.method || "GET").toUpperCase();

    // Public token-gated media route (serves generated images/videos/audio from agy CLI)
    const mediaMatch = pathname.match(/^\/media\/([a-f0-9]{24}\.[a-z0-9]{2,5})$/i);
    if (mediaMatch && (method === "GET" || method === "HEAD")) {
      const rec = getRegisteredMedia(mediaMatch[1]);
      if (!rec) return sendJson(res, 404, { ok: false, error: "Media not found or expired." });
      res.writeHead(200, {
        "Content-Type": rec.mime,
        "Content-Length": String(rec.size),
        "Cache-Control": "private, max-age=86400",
        ...SECURITY_HEADERS,
      });
      if (method === "HEAD") return res.end();
      const rs = fs.createReadStream(rec.filePath);
      rs.on("error", () => { try { res.end(); } catch {} });
      return rs.pipe(res);
    }

    // Public minimal health endpoint
    if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
      const payload = {
        ok: true,
        status: "ok",
        service: "agy-router",
        version: ROUTER_VERSION,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        timestamp: new Date().toISOString()
      };
      if (method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS });
        return res.end();
      }
      return sendJson(res, 200, payload);
    }

    // Client inference routes (ALWAYS require valid router API key)
    if (pathname === "/v1/models" || pathname === "/models" || pathname === "/v1/chat/completions" || pathname === "/v1/messages") {
      const isAnthropic = pathname === "/v1/messages";
      const failAuth = (status, msg, type, code) =>
        isAnthropic ? sendAnthropicError(res, status, msg, type) : sendOpenAiError(res, status, msg, type, code);

      const rawKey = extractClientApiKey(req);
      if (!rawKey) {
        return failAuth(401, "Missing API key. Provide 'Authorization: Bearer agyr-...' or 'x-api-key'.", "authentication_error", "invalid_api_key");
      }

      if ((pathname === "/v1/models" || pathname === "/models") && method === "GET") {
        const keyCheck = core.verifyKey(rawKey, "", { consumeRateLimit: false, checkDailyLimit: false });
        if (!keyCheck.ok) {
          if (keyCheck.status === 429 && keyCheck.retryAfterSec) {
            res.setHeader("Retry-After", String(keyCheck.retryAfterSec));
          }
          return failAuth(keyCheck.status || 401, keyCheck.error || "Invalid API key.", keyCheck.type || "authentication_error", keyCheck.code || "invalid_api_key");
        }
        return handleOpenAiListModels(req, res, {
          listModels: core.listModels,
          keyInfo: keyCheck.keyRecord || keyCheck.key
        });
      }

      if (pathname === "/v1/chat/completions" && method === "POST") {
        const parsed = await readJsonBodyStrict(req, MAX_INFERENCE_BODY_BYTES);
        if (!parsed.ok) return sendOpenAiError(res, parsed.status, parsed.error);
        const effectiveModel = String(parsed.value?.model || core.getDefaultModel() || "").trim();
        const keyCheck = core.verifyKey(rawKey, effectiveModel);
        if (!keyCheck.ok) {
          if (keyCheck.status === 429 && keyCheck.retryAfterSec) {
            res.setHeader("Retry-After", String(keyCheck.retryAfterSec));
          }
          return failAuth(keyCheck.status || 401, keyCheck.error || "Invalid API key.", keyCheck.type || "authentication_error", keyCheck.code || "invalid_api_key");
        }
        const requestId = `req_${crypto.randomBytes(8).toString("hex")}`;
        const mediaBaseUrl = deriveBaseUrl(req, config, {});
        const runInferenceWithMedia = async (params) => {
          const origOnDelta = params.onDelta;
          const res = await core.runInference(params);
          if (res && typeof res.text === "string") {
            const rewritten = rewriteLocalMediaPaths(res.text, mediaBaseUrl);
            if (rewritten !== res.text) {
              res.text = rewritten;
              if (params.stream && typeof origOnDelta === "function") {
                const mediaUrls = [...rewritten.matchAll(/https?:\/\/[^\s)"'<>]+\/media\/[a-f0-9]{24}\.[a-z0-9]{2,5}/gi)].map((m) => m[0]);
                const unique = [...new Set(mediaUrls)];
                if (unique.length) {
                  origOnDelta("\n\n" + unique.map((u) => {
                    const isImg = /\.(jpg|jpeg|png|webp|gif)$/i.test(u);
                    return isImg ? `![Media](${u})` : `[Unduh Media](${u})`;
                  }).join("\n"));
                }
              }
            }
          }
          return res;
        };
        return handleOpenAiChatCompletions(req, res, {
          body: { ...parsed.value, model: effectiveModel },
          keyInfo: keyCheck.keyRecord || keyCheck.key,
          requestId,
          runInference: runInferenceWithMedia,
          getDefaultModel: core.getDefaultModel
        });
      }

      if (pathname === "/v1/messages" && method === "POST") {
        const parsed = await readJsonBodyStrict(req, MAX_INFERENCE_BODY_BYTES);
        if (!parsed.ok) return sendAnthropicError(res, parsed.status, parsed.error);
        const effectiveModel = String(parsed.value?.model || core.getDefaultModel() || "").trim();
        const keyCheck = core.verifyKey(rawKey, effectiveModel);
        if (!keyCheck.ok) {
          if (keyCheck.status === 429 && keyCheck.retryAfterSec) {
            res.setHeader("Retry-After", String(keyCheck.retryAfterSec));
          }
          return failAuth(keyCheck.status || 401, keyCheck.error || "Invalid API key.", keyCheck.type || "authentication_error", keyCheck.code || "invalid_api_key");
        }
        const requestId = `req_${crypto.randomBytes(8).toString("hex")}`;
        return handleAnthropicMessages(req, res, {
          body: { ...parsed.value, model: effectiveModel },
          keyInfo: keyCheck.keyRecord || keyCheck.key,
          requestId,
          runInference: core.runInference,
          getDefaultModel: core.getDefaultModel
        });
      }

      return failAuth(405, `Method ${method} not allowed for ${pathname}.`, "invalid_request_error", "method_not_allowed");
    }

    // Admin API routes
    if (pathname.startsWith("/api/")) {
      const auth = getAuthContext(req);
      const isMutating = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";

      if (pathname === "/api/auth/status" && method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          authRequired: auth.authRequired,
          authMode: auth.authMode,
          authenticated: auth.authenticated,
          isLoopback: auth.isLoopback,
          isProxied: auth.isProxied,
          warning: auth.warning,
          bootId
        });
      }

      if (pathname === "/api/auth/login" && method === "POST") {
        if (!isSameOriginReq(req)) {
          return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request." });
        }
        if (!auth.authRequired && auth.authMode === "loopback") {
          return sendJson(res, 200, { ok: true, authMode: "loopback", authRequired: false });
        }
        const clientIp = getClientIp(req);
        const rl = checkLoginRateLimit(clientIp);
        if (rl.limited) {
          return sendJson(res, 429, { ok: false, error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${rl.retryAfterSec} detik.` }, {
            "Retry-After": String(rl.retryAfterSec)
          });
        }
        const parsed = await readJsonBodyStrict(req, 32 * 1024);
        if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
        const provided = String(parsed.value.key || parsed.value.adminKey || parsed.value.password || "").trim();
        if (safeEqualStr(provided, effectiveAdminKey)) {
          loginFailures.delete(clientIp);
          const sid = makeSid();
          const sec = isHttpsReq(req) ? "; Secure" : "";
          return sendJson(res, 200, { ok: true, authMode: auth.authMode }, {
            "Set-Cookie": `${SID_COOKIE_NAME}=${encodeURIComponent(sid)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SID_MAX_AGE_SEC}${sec}`
          });
        }
        recordLoginFailure(clientIp);
        return sendJson(res, 401, { ok: false, error: "Admin key salah." });
      }

      if (pathname === "/api/auth/logout" && method === "POST") {
        if (!isSameOriginReq(req)) {
          return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request." });
        }
        const cookies = parseCookies(req);
        if (cookies[SID_COOKIE_NAME]) {
          revokedSids.set(cookies[SID_COOKIE_NAME], Date.now() + SID_MAX_AGE_MS);
        }
        const sec = isHttpsReq(req) ? "; Secure" : "";
        return sendJson(res, 200, { ok: true }, {
          "Set-Cookie": `${SID_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${sec}`
        });
      }

      // Enforce admin auth on all other /api/* routes
      if (!auth.authenticated) {
        return sendJson(res, 401, {
          ok: false,
          error: "Admin authentication required.",
          authMode: auth.authMode
        });
      }
      if (isMutating && !auth.usedHeader && !isSameOriginReq(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request." });
      }

      try {
        if (pathname === "/api/overview" && method === "GET") {
          const data = await core.getOverview({ req, config, startedAt, bootId, version: ROUTER_VERSION, auth });
          return sendJson(res, 200, data);
        }

        if (pathname === "/api/quotas" && method === "GET") {
          return sendJson(res, 200, await core.getQuotas({ cacheOnly: true }));
        }

        if (pathname === "/api/quotas/refresh" && method === "POST") {
          const parsed = await readJsonBodyStrict(req, 64 * 1024);
          if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
          return sendJson(res, 200, await core.getQuotas({
            force: true,
            accountId: parsed.value.accountId || "",
            includeDisabled: parsed.value.includeDisabled === true,
          }));
        }

        if (pathname === "/api/stats" && method === "GET") {
          const range = url.searchParams.get("range") || "24h";
          return sendJson(res, 200, await core.getStats(range));
        }

        if (pathname === "/api/logs" && method === "GET") {
          return sendJson(res, 200, await core.getLogs({
            limit: url.searchParams.get("limit"),
            model: url.searchParams.get("model") || "",
            accountId: url.searchParams.get("accountId") || "",
            keyId: url.searchParams.get("keyId") || "",
            status: url.searchParams.get("status") || ""
          }));
        }

        if (pathname === "/api/stats/reset" && method === "POST") {
          return sendJson(res, 200, await core.resetStats());
        }

        if (pathname === "/api/keys" && method === "GET") {
          return sendJson(res, 200, await core.listKeys());
        }

        if (pathname === "/api/keys" && method === "POST") {
          const parsed = await readJsonBodyStrict(req, 128 * 1024);
          if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
          const created = await core.createKey(parsed.value);
          return sendJson(res, 201, created);
        }

        const keyMatch = pathname.match(/^\/api\/keys\/([^/]+)$/);
        if (keyMatch) {
          const decoded = safeDecodeUri(keyMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid key ID encoding." });
          const keyId = decoded.value;
          if (method === "PATCH") {
            const parsed = await readJsonBodyStrict(req, 128 * 1024);
            if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
            return sendJson(res, 200, await core.updateKey(keyId, parsed.value));
          }
          if (method === "DELETE") {
            return sendJson(res, 200, await core.deleteKey(keyId));
          }
        }

        if (pathname === "/api/accounts" && method === "GET") {
          return sendJson(res, 200, await core.listAccounts());
        }

        if (pathname === "/api/accounts" && method === "POST") {
          const parsed = await readJsonBodyStrict(req, 128 * 1024);
          if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
          return sendJson(res, 201, await core.createAccount(parsed.value));
        }

        const accLoginStartMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login\/start$/);
        if (accLoginStartMatch && method === "POST") {
          const decoded = safeDecodeUri(accLoginStartMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid account ID encoding." });
          return sendJson(res, 200, await core.startAccountLogin(decoded.value));
        }

        const accLoginCompleteMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login\/complete$/);
        if (accLoginCompleteMatch && method === "POST") {
          const decoded = safeDecodeUri(accLoginCompleteMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid account ID encoding." });
          const parsed = await readJsonBodyStrict(req, 64 * 1024);
          if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
          return sendJson(res, 200, await core.completeAccountLogin(decoded.value, parsed.value?.code || parsed.value?.url || ""));
        }

        const accLoginCancelMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login\/cancel$/);
        if (accLoginCancelMatch && method === "POST") {
          const decoded = safeDecodeUri(accLoginCancelMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid account ID encoding." });
          return sendJson(res, 200, await core.cancelAccountLogin(decoded.value));
        }

        const accTestMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/test$/);
        if (accTestMatch && method === "POST") {
          const decoded = safeDecodeUri(accTestMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid account ID encoding." });
          return sendJson(res, 200, await core.testAccount(decoded.value));
        }

        const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
        if (accMatch) {
          const decoded = safeDecodeUri(accMatch[1]);
          if (!decoded.ok) return sendJson(res, 400, { ok: false, error: "Invalid account ID encoding." });
          const accountId = decoded.value;
          if (method === "PATCH") {
            const parsed = await readJsonBodyStrict(req, 128 * 1024);
            if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
            return sendJson(res, 200, await core.updateAccount(accountId, parsed.value));
          }
          if (method === "DELETE") {
            return sendJson(res, 200, await core.deleteAccount(accountId));
          }
        }

        if (pathname === "/api/settings" && method === "GET") {
          return sendJson(res, 200, await core.getSettings());
        }

        if (pathname === "/api/settings" && method === "PATCH") {
          const parsed = await readJsonBodyStrict(req, 128 * 1024);
          if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, error: parsed.error });
          return sendJson(res, 200, await core.updateSettings(parsed.value));
        }

        if (pathname === "/api/models" && method === "GET") {
          const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1";
          return sendJson(res, 200, await core.listModelsAdmin({ force }));
        }

        if (pathname === "/api/tunnel" && method === "GET") {
          return sendJson(res, 200, quickTunnel.getStatus());
        }

        if (pathname === "/api/tunnel/start" && method === "POST") {
          const st = await quickTunnel.start();
          return sendJson(res, st.url ? 200 : 500, { ...st, ok: Boolean(st.url) });
        }

        if (pathname === "/api/tunnel/stop" && method === "POST") {
          return sendJson(res, 200, quickTunnel.stop());
        }

        if (pathname === "/api/update" && method === "GET") {
          return sendJson(res, 200, checkRouterUpdate());
        }

        if (pathname === "/api/update" && method === "POST") {
          const result = applyRouterUpdate();
          sendJson(res, result.ok ? 200 : 400, result);
          if (result.updated) {
            setTimeout(() => {
              try { quickTunnel.stop(); } catch {}
              if (process.env.INVOCATION_ID) {
                // Under systemd (Restart=on-failure), exit non-zero so systemd restarts cleanly.
                process.exit(75);
              }
              try {
                server.close(() => {
                  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "src", "server.js")], {
                    cwd: PROJECT_ROOT,
                    detached: true,
                    stdio: "ignore",
                    env: { ...process.env },
                  });
                  child.unref();
                  process.exit(0);
                });
                setTimeout(() => process.exit(75), 1500).unref();
              } catch {
                process.exit(75);
              }
            }, 400);
          }
          return;
        }

        if (pathname === "/api/snippets" && method === "GET") {
          const settingsResp = await core.getSettings();
          const settings = settingsResp?.settings || {};
          const fallbackUrl = deriveBaseUrl(req, config, settings);
          const baseUrl = normalizeBaseUrl(url.searchParams.get("baseUrl") || fallbackUrl, fallbackUrl);
          const defaultModel = settings.defaultModel || core.getDefaultModel() || "gemini-4-hydrogen-medium";
          return sendJson(res, 200, { ok: true, ...buildSnippets(baseUrl, defaultModel) });
        }

        return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${method} ${pathname}` });
      } catch (err) {
        const status = Number(err?.statusCode || err?.status || 500);
        return sendJson(res, status >= 400 && status <= 599 ? status : 500, {
          ok: false,
          error: String(err?.message || "Internal server error.")
        });
      }
    }

    // Static dashboard files
    if (method === "GET" || method === "HEAD") {
      return serveStaticFile(req, res, publicDir);
    }

    return sendJson(res, 405, { ok: false, error: "Method not allowed." });
  });

  return { server, config, bootId, quickTunnel, localTokenPath: localTokenInfo?.path || null, envAdminKeyConfigured: Boolean(envAdminKey) };
}

export function startRouterServer() {
  const ctx = createRouterServer();
  const { server, config, quickTunnel, localTokenPath, envAdminKeyConfigured } = ctx;

  server.listen(config.port, config.host, () => {
    console.log(`[agy-router] v${ROUTER_VERSION} listening on http://${config.host}:${config.port}`);
    if (envAdminKeyConfigured) {
      console.log("[agy-router] Admin API auth: AGY_ROUTER_ADMIN_KEY enabled.");
    } else {
      console.log(`[agy-router] Admin API auth: loopback-only (non-loopback/proxy requires token in ${localTokenPath}).`);
    }
  });

  const shutdown = (sig) => {
    console.log(`[agy-router] Received ${sig}, shutting down...`);
    try { quickTunnel?.stop?.(); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return ctx;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  startRouterServer();
}
