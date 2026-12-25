import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { createAccountManager } from "./accounts.js";
import {
  classifyError,
  execAgyCommand,
  runAgyPrint,
  sanitizeModelId,
  stripNoise,
} from "./agy-runner.js";
import { DEFAULT_SETTINGS, normalizeSettings } from "./config.js";
import { createKeyManager } from "./keys.js";
import { createQuotaManager } from "./quota.js";
import { createStatsManager } from "./stats.js";
import { createStore } from "./store.js";

export function parseModelsOutput(raw) {
  const clean = stripNoise(raw);
  const models = [];
  const seen = new Set();
  for (const line of clean.split("\n")) {
    const t = line.trim();
    if (!t || /^model/i.test(t) && /name|label/i.test(t)) continue;
    const m = t.match(/^([a-zA-Z0-9._:-]+)(?:\t+|\s{2,})(.+)$/);
    if (m) {
      const id = m[1].trim();
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, label: m[2].trim() });
      }
    }
  }
  return models;
}

export function selectAccountsByStrategy(eligible, strategy = "highest-quota", state = {}) {
  const list = [...eligible];
  if (strategy === "off") {
    if (list.length <= 1) return list;
    list.sort((a, b) =>
      (Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)))
      || (b.priority - a.priority)
      || a.id.localeCompare(b.id),
    );
    return [list[0]];
  }
  if (list.length <= 1) return list;

  const getQuota = typeof state.getQuota === "function" ? state.getQuota : () => null;
  const cursor = Number.isFinite(state.rrCursor) ? state.rrCursor : 0;

  if (strategy === "round-robin") {
    const sorted = list.sort((a, b) => a.id.localeCompare(b.id));
    const offset = Math.abs(cursor) % sorted.length;
    return [...sorted.slice(offset), ...sorted.slice(0, offset)];
  }

  if (strategy === "priority") {
    return list.sort((a, b) =>
      (b.priority - a.priority)
      || (a.activeRequests - b.activeRequests)
      || (b.weight - a.weight)
      || String(a.lastUsedAt || "").localeCompare(String(b.lastUsedAt || "")),
    );
  }

  if (strategy === "least-used") {
    return list.sort((a, b) =>
      (a.activeRequests - b.activeRequests)
      || (a.totalRequests - b.totalRequests)
      || (b.priority - a.priority)
      || String(a.lastUsedAt || "").localeCompare(String(b.lastUsedAt || "")),
    );
  }

  // Default: highest-quota (unknown quota treated optimistically as 100 so fresh accounts get probed).
  return list.sort((a, b) => {
    const qa = getQuota(a.id);
    const qb = getQuota(b.id);
    const pa = (qa && qa.ok && typeof qa.minPercent === "number") ? qa.minPercent : 100;
    const pb = (qb && qb.ok && typeof qb.minPercent === "number") ? qb.minPercent : 100;
    return (pb - pa)
      || (b.priority - a.priority)
      || (a.activeRequests - b.activeRequests)
      || String(a.lastUsedAt || "").localeCompare(String(b.lastUsedAt || ""));
  });
}

export function createRouterEngine(deps = {}) {
  const config = deps.config;
  if (!config) throw new Error("createRouterEngine requires config");

  const store = deps.store || createStore(config.dataDir);
  const accounts = deps.accounts || createAccountManager(config, store);
  const keys = deps.keys || createKeyManager(store);
  const stats = deps.stats || createStatsManager(store);

  const runner = {
    runAgyPrint: deps.runner?.runAgyPrint || runAgyPrint,
    execAgyCommand: deps.runner?.execAgyCommand || execAgyCommand,
  };

  function getSettings() {
    const raw = store.readSettings({});
    return normalizeSettings({ ...DEFAULT_SETTINGS, ...raw }, config);
  }

  function updateSettings(patch = {}) {
    const current = getSettings();
    const merged = normalizeSettings({ ...current, ...(patch && typeof patch === "object" ? patch : {}) }, config);
    store.writeSettings(merged);
    return merged;
  }

  const quota = deps.quota || createQuotaManager(config, accounts, {
    store,
    execFn: runner.execAgyCommand,
    getTtlMs: () => getSettings().quotaCacheTtlMs,
  });

  let rrCursor = 0;
  let versionCache = { value: "", fetchedAt: 0 };
  let modelsCache = { models: [], updatedAt: null, fetchedAt: 0, error: "" };
  let modelsInFlight = null;

  async function getAgyVersion({ force = false } = {}) {
    if (!force && versionCache.value && (Date.now() - versionCache.fetchedAt) < 10 * 60 * 1000) {
      return versionCache.value;
    }
    const r = await runner.execAgyCommand({
      agyBin: config.agyBin,
      args: ["--version"],
      env: { homeDir: config.defaultHome, isolated: false },
      timeoutMs: 8000,
    });
    const out = stripNoise(r.stdout).split("\n").pop()?.trim() || "unknown";
    versionCache = { value: out, fetchedAt: Date.now() };
    return out;
  }

  async function listModels({ force = false, accountId = null } = {}) {
    if (!force && !accountId && modelsCache.models.length > 0 && (Date.now() - modelsCache.fetchedAt) < config.modelsCacheTtlMs) {
      return {
        ok: true,
        updatedAt: modelsCache.updatedAt,
        models: modelsCache.models,
      };
    }

    if (!accountId && modelsInFlight) return modelsInFlight;

    const work = (async () => {
      const allAccounts = accounts.listAccounts();
      const targets = accountId
        ? allAccounts.filter((a) => a.id === accountId)
        : allAccounts.filter((a) => a.enabled && a.loggedIn);

      if (!targets.length) {
        return {
          ok: false,
          updatedAt: modelsCache.updatedAt,
          models: modelsCache.models,
          error: "Belum ada akun AGY yang aktif dan login.",
        };
      }

      const merged = new Map();
      const errors = [];

      await Promise.all(targets.map(async (acc) => {
        const env = accounts.getAccountEnv(acc.id) || { homeDir: config.defaultHome, isolated: false };
        const r = await runner.execAgyCommand({
          agyBin: config.agyBin,
          args: ["--no-server", "models"],
          env,
          timeoutMs: 25000,
        });
        if (!r.ok) {
          errors.push(`${acc.label}: ${r.error || "failed"}`);
          return;
        }
        const parsed = parseModelsOutput(r.stdout);
        for (const m of parsed) {
          if (!merged.has(m.id)) {
            merged.set(m.id, {
              id: m.id,
              label: m.label,
              ownedBy: "agy-router",
              accounts: [],
            });
          }
          const slot = merged.get(m.id);
          if (!slot.accounts.includes(acc.id)) slot.accounts.push(acc.id);
        }
      }));

      const list = [...merged.values()];
      const updatedAt = new Date().toISOString();
      if (list.length > 0 && !accountId) {
        modelsCache = { models: list, updatedAt, fetchedAt: Date.now(), error: "" };
      }

      return {
        ok: list.length > 0,
        updatedAt: list.length > 0 ? updatedAt : modelsCache.updatedAt,
        models: list.length > 0 ? list : modelsCache.models,
        ...(list.length === 0 ? { error: errors.join("; ") || "Gagal memuat daftar model." } : {}),
      };
    })().finally(() => {
      if (!accountId) modelsInFlight = null;
    });

    if (!accountId) modelsInFlight = work;
    return work;
  }

  function getEligibleAccounts({ allowedAccountIds = [], quotaThresholdPct = null, maxConcurrent = null } = {}) {
    const settings = getSettings();
    const threshold = quotaThresholdPct !== null ? quotaThresholdPct : settings.quotaThresholdPct;
    const maxConc = maxConcurrent !== null ? maxConcurrent : settings.maxConcurrentPerAccount;
    const allowSet = Array.isArray(allowedAccountIds) && allowedAccountIds.length > 0
      ? new Set(allowedAccountIds)
      : null;

    const all = accounts.listAccounts((id) => quota.getAccountQuotaCached(id));
    const reasons = [];
    const eligible = [];
    let busyCount = 0;

    for (const acc of all) {
      if (!acc.enabled) {
        reasons.push(`${acc.id}:disabled`);
        continue;
      }
      if (allowSet && !allowSet.has(acc.id)) {
        reasons.push(`${acc.id}:not_allowed_by_key`);
        continue;
      }
      if (!acc.loggedIn) {
        reasons.push(`${acc.id}:unauthenticated`);
        continue;
      }
      if (accounts.isCoolingDown(acc.id)) {
        reasons.push(`${acc.id}:cooling_down`);
        continue;
      }
      const q = quota.getAccountQuotaCached(acc.id);
      if (q && q.ok && typeof q.minPercent === "number" && q.minPercent <= threshold) {
        reasons.push(`${acc.id}:quota_${q.minPercent}pct`);
        continue;
      }
      if (acc.activeRequests >= maxConc) {
        busyCount += 1;
        reasons.push(`${acc.id}:busy`);
        continue;
      }
      eligible.push(acc);
    }

    return { eligible, reasons, busyCount, totalAccounts: all.length };
  }

  function routeRequest(reqOpts = {}) {
    const emitter = new EventEmitter();
    const requestId = String(reqOpts.requestId || `req_${crypto.randomBytes(6).toString("hex")}`);
    const protocol = String(reqOpts.protocol || "openai");
    const settings = getSettings();
    const keyInfo = reqOpts.keyInfo || null;
    const timeoutMs = Number(reqOpts.timeoutMs) > 0 ? Number(reqOpts.timeoutMs) : settings.requestTimeoutMs;
    const externalSignal = reqOpts.signal || null;
    const internalAbort = new AbortController();

    let aborted = false;
    const onExternalAbort = () => {
      aborted = true;
      internalAbort.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        aborted = true;
        internalAbort.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    emitter.requestId = requestId;
    emitter.abort = () => {
      aborted = true;
      internalAbort.abort();
    };

    const startMs = Date.now();
    let safeModel = "";
    try {
      safeModel = sanitizeModelId(reqOpts.model || settings.defaultModel, settings.defaultModel);
    } catch (err) {
      const completion = Promise.resolve().then(() => {
        if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
        const payload = {
          ok: false,
          requestId,
          error: err.message,
          status: err.status || 400,
          code: err.code || "invalid_model",
          attempts: 0,
        };
        emitter.emit("error", payload);
        return payload;
      });
      emitter.completion = completion;
      return emitter;
    }

    const promptPreview = settings.logPrompts
      ? String(reqOpts.prompt || reqOpts.messages?.slice(-1)?.[0]?.content || "").slice(0, 240)
      : "";

    emitter.completion = (async () => {
      // Yield one microtask so callers can attach EventEmitter listeners before any event fires.
      await Promise.resolve();
      try {
        const { eligible, reasons, busyCount } = getEligibleAccounts({
          allowedAccountIds: keyInfo?.allowedAccountIds || [],
          quotaThresholdPct: settings.quotaThresholdPct,
          maxConcurrent: settings.maxConcurrentPerAccount,
        });

        if (!eligible.length) {
          const isBusy = busyCount > 0;
          const status = isBusy ? 429 : 503;
          const code = isBusy ? "accounts_busy" : "no_eligible_accounts";
          const errorMsg = isBusy
            ? `Semua akun AGY sedang sibuk (batas ${settings.maxConcurrentPerAccount} concurrent/akun). Coba sebentar lagi.`
            : `Tidak ada akun AGY yang siap dipakai (${reasons.join(", ") || "pool kosong"}).`;

          stats.recordRequest({
            requestId,
            protocol,
            model: safeModel,
            keyId: keyInfo?.id || "",
            keyName: keyInfo?.name || "",
            keyPrefix: keyInfo?.prefix || "",
            accountId: "",
            accountLabel: "-",
            failover: false,
            attempts: 0,
            status,
            ok: false,
            latencyMs: Math.max(0, Date.now() - startMs),
            stream: reqOpts.stream === true,
            error: errorMsg,
            promptPreview,
          }, { logPrompts: settings.logPrompts });

          if (keyInfo?.id) {
            keys.recordKeyUsage(keyInfo.id, { ok: false, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
          }

          const payload = { ok: false, requestId, error: errorMsg, status, code, attempts: 0 };
          emitter.emit("error", payload);
          return payload;
        }

        const ordered = selectAccountsByStrategy(eligible, settings.routingStrategy, {
          getQuota: (id) => quota.getAccountQuotaCached(id),
          rrCursor,
        });
        if (settings.routingStrategy === "round-robin") {
          rrCursor = (rrCursor + 1) % 1_000_000;
        }

        const maxAttempts = settings.routingStrategy === "off"
          ? 1
          : Math.min(ordered.length, Math.max(1, settings.maxFailoverAttempts));
        let lastError = null;
        let attempts = 0;

        for (let i = 0; i < maxAttempts; i++) {
          if (aborted) break;
          const acc = ordered[i];
          attempts += 1;
          let emittedAnyDelta = false;

          emitter.emit("attempt", { attempt: attempts, accountId: acc.id, label: acc.label });
          accounts.incrementActive(acc.id);

          let res;
          try {
            const env = accounts.getAccountEnv(acc.id) || { homeDir: config.defaultHome, isolated: false };
            res = await runner.runAgyPrint({
              agyBin: config.agyBin,
              model: safeModel,
              effort: reqOpts.effort || "",
              prompt: reqOpts.prompt || "",
              system: reqOpts.system || "",
              messages: reqOpts.messages || null,
              stop: reqOpts.stop || null,
              env,
              timeoutMs,
              signal: internalAbort.signal,
              useNoServer: reqOpts.useNoServer !== false,
              denyTools: reqOpts.denyTools !== false,
              maxPromptBytes: config.maxPromptBytes,
              onEvent: (ev) => {
                if (aborted) return;
                if (ev.type === "delta" && ev.text) {
                  emittedAnyDelta = true;
                  emitter.emit("delta", { text: ev.text, accountId: acc.id });
                } else if (ev.type === "thinking" && ev.text) {
                  emitter.emit("thinking", { text: ev.text, accountId: acc.id });
                } else if (ev.type === "usage" && ev.usage) {
                  emitter.emit("usage", ev.usage);
                }
              },
            });
          } finally {
            accounts.decrementActive(acc.id);
          }

          if (res.ok) {
            const latencyMs = Math.max(0, Date.now() - startMs);
            const usage = res.usage || { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0, estimated: true };
            accounts.markSuccess(acc.id);

            stats.recordRequest({
              requestId,
              protocol,
              model: safeModel,
              keyId: keyInfo?.id || "",
              keyName: keyInfo?.name || "",
              keyPrefix: keyInfo?.prefix || "",
              accountId: acc.id,
              accountLabel: acc.label,
              failover: attempts > 1,
              attempts,
              status: 200,
              ok: true,
              latencyMs,
              inputTokens: usage.input_tokens,
              outputTokens: usage.output_tokens,
              thinkingTokens: usage.thinking_tokens,
              cacheTokens: usage.cache_read_tokens,
              totalTokens: usage.total_tokens,
              stream: reqOpts.stream === true,
              estimated: usage.estimated === true,
              promptPreview,
              responsePreview: settings.logPrompts ? res.text.slice(0, 240) : "",
            }, { logPrompts: settings.logPrompts });

            if (keyInfo?.id) {
              keys.recordKeyUsage(keyInfo.id, {
                ok: true,
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                totalTokens: usage.total_tokens,
              });
            }

            const donePayload = {
              ok: true,
              requestId,
              text: res.text,
              thinking: res.thinking || "",
              usage,
              model: safeModel,
              accountId: acc.id,
              accountLabel: acc.label,
              failover: attempts > 1,
              attempts,
              latencyMs,
              finishReason: "stop",
              conversationId: res.conversationId || "",
            };
            emitter.emit("done", donePayload);
            return donePayload;
          }

          // Failure path.
          const info = res.errorInfo || classifyError(res.error);
          lastError = {
            ...info,
            accountId: acc.id,
            accountLabel: acc.label,
            message: res.error || info.message,
          };

          if (res.aborted || aborted) {
            break;
          }

          const cooldownSec = info.isQuota
            ? Math.max(settings.cooldownSeconds, 300)
            : info.isAuth
              ? Math.max(settings.cooldownSeconds, 120)
              : settings.cooldownSeconds;

          accounts.markError(acc.id, lastError.message, {
            isCooldown: info.retryable,
            cooldownSeconds: cooldownSec,
          });
          if (info.isQuota) quota.clearCache(acc.id);

          const canFailover = info.retryable && !emittedAnyDelta && (i + 1) < maxAttempts && !aborted;
          if (!canFailover) {
            break;
          }
        }

        const latencyMs = Math.max(0, Date.now() - startMs);
        const finalStatus = aborted ? 499 : (lastError?.status || 502);
        const finalCode = aborted ? "aborted" : (lastError?.code || "upstream_error");
        const finalMsg = aborted ? "Request aborted by client" : (lastError?.message || "AGY request failed");

        stats.recordRequest({
          requestId,
          protocol,
          model: safeModel,
          keyId: keyInfo?.id || "",
          keyName: keyInfo?.name || "",
          keyPrefix: keyInfo?.prefix || "",
          accountId: lastError?.accountId || "",
          accountLabel: lastError?.accountLabel || "-",
          failover: attempts > 1,
          attempts,
          status: finalStatus,
          ok: false,
          latencyMs,
          stream: reqOpts.stream === true,
          error: finalMsg,
          promptPreview,
        }, { logPrompts: settings.logPrompts });

        if (keyInfo?.id) {
          keys.recordKeyUsage(keyInfo.id, { ok: false, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        }

        const errPayload = {
          ok: false,
          requestId,
          error: finalMsg,
          status: finalStatus,
          code: finalCode,
          accountId: lastError?.accountId || "",
          attempts,
          failover: attempts > 1,
          latencyMs,
        };
        emitter.emit("error", errPayload);
        return errPayload;
      } finally {
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    })();

    return emitter;
  }

  async function complete(reqOpts = {}) {
    const em = routeRequest({ ...reqOpts, stream: false });
    // Prevent Node unhandled EventEmitter 'error' throw when caller awaits completion.
    em.on("error", () => {});
    return em.completion;
  }

  async function testAccount(accountId) {
    const startMs = Date.now();
    const acc = accounts.getAccount(accountId);
    if (!acc) {
      return { ok: false, status: 404, accountId, error: "Akun tidak ditemukan." };
    }
    if (!acc.loggedIn) {
      return {
        ok: false,
        accountId: acc.id,
        label: acc.label,
        latencyMs: Math.max(0, Date.now() - startMs),
        modelsCount: 0,
        agyVersion: await getAgyVersion(),
        quotaOk: false,
        error: "Akun belum login.",
        message: `Jalankan: ${acc.loginCommand}`,
      };
    }

    const [agyVersion, modelsRes, quotaRes] = await Promise.all([
      getAgyVersion(),
      listModels({ force: true, accountId: acc.id }),
      quota.fetchAccountQuota(acc, { force: true }),
    ]);

    const ok = Boolean(modelsRes.ok || quotaRes.ok);
    if (ok) accounts.clearCooldown(acc.id);

    return {
      ok,
      accountId: acc.id,
      label: acc.label,
      latencyMs: Math.max(0, Date.now() - startMs),
      modelsCount: Array.isArray(modelsRes.models) ? modelsRes.models.length : 0,
      agyVersion,
      quotaOk: quotaRes.ok === true,
      minPercent: quotaRes.minPercent,
      error: ok ? "" : (quotaRes.error || modelsRes.error || "Tes akun gagal."),
      message: ok
        ? `OK · ${modelsRes.models?.length || 0} model · kuota ${quotaRes.ok ? `min ${quotaRes.minPercent}%` : "tidak terbaca"}`
        : (quotaRes.error || modelsRes.error || "Tes akun gagal."),
    };
  }

  function getRoutingOverview() {
    const all = accounts.listAccounts((id) => quota.getAccountQuotaCached(id));
    const { eligible } = getEligibleAccounts();
    return {
      total: all.length,
      enabled: all.filter((a) => a.enabled).length,
      eligible: eligible.length,
      coolingDown: all.filter((a) => a.status === "cooling_down").length,
      loggedIn: all.filter((a) => a.loggedIn).length,
    };
  }

  return {
    config,
    store,
    accounts,
    quota,
    keys,
    stats,
    getSettings,
    updateSettings,
    getAgyVersion,
    listModels,
    getEligibleAccounts,
    routeRequest,
    complete,
    testAccount,
    getRoutingOverview,
  };
}
