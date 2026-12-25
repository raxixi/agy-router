import { execAgyCommand, isAuthError, stripNoise } from "./agy-runner.js";

const TZ_OFFSETS = {
  UTC: "+00:00",
  GMT: "+00:00",
  Z: "+00:00",
  WIB: "+07:00",
  ICT: "+07:00",
  WITA: "+08:00",
  SGT: "+08:00",
  HKT: "+08:00",
  MYT: "+08:00",
  WIT: "+09:00",
  JST: "+09:00",
  KST: "+09:00",
  EST: "-05:00",
  EDT: "-04:00",
  CDT: "-05:00",
  MST: "-07:00",
  MDT: "-06:00",
  PST: "-08:00",
  PDT: "-07:00",
  CET: "+01:00",
  CEST: "+02:00",
};

function getHostOffsetIso() {
  const offsetMin = -new Date().getTimezoneOffset(); // e.g. +480 for UTC+8
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function getHostTzAbbr() {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(new Date());
    return parts.find((p) => p.type === "timeZoneName")?.value || "";
  } catch {
    return "";
  }
}

function getHostTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

export function parseResetTimestamp(resetRaw, nowMs = Date.now()) {
  const raw = String(resetRaw || "").trim();
  if (!raw) return { resetAt: "", resetAtRaw: "", resetInSec: null };

  // Direct ISO 8601 parse.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      return {
        resetAt: new Date(ms).toISOString(),
        resetAtRaw: raw,
        resetInSec: Math.max(0, Math.round((ms - nowMs) / 1000)),
      };
    }
  }

  // CLI format: "2027-01-01 18:08 CST" or "2026-12-25 23:08:30 UTC"
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\s+([A-Z]{2,5}|[+-]\d{2}:?\d{2}))?$/i);
  if (m) {
    const datePart = m[1];
    const timePart = m[2].length === 5 ? `${m[2]}:00` : m[2];
    const tzToken = (m[3] || "").toUpperCase();
    const hostOffsetMin = -new Date().getTimezoneOffset();
    const hostTz = getHostTimeZone();
    let offset = "";
    if (/^[+-]\d{2}:\d{2}$/.test(tzToken)) {
      offset = tzToken;
    } else if (/^[+-]\d{4}$/.test(tzToken)) {
      offset = `${tzToken.slice(0, 3)}:${tzToken.slice(3)}`;
    } else if (tzToken && tzToken === getHostTzAbbr().toUpperCase()) {
      offset = getHostOffsetIso();
    } else if (tzToken === "CST") {
      // Disambiguates China Standard Time (+08:00, e.g. Asia/Shanghai) vs US Central (-06:00).
      // Node Intl short timeZoneName often returns "GMT+8" instead of "CST".
      const isChinaTz = hostOffsetMin === 480
        || /^(?:Asia\/(?:Shanghai|Taipei|Macau|Chongqing|Harbin|Urumqi)|PRC|ROC)$/i.test(hostTz);
      offset = isChinaTz ? "+08:00" : "-06:00";
    } else if (TZ_OFFSETS[tzToken]) {
      offset = TZ_OFFSETS[tzToken];
    } else {
      offset = getHostOffsetIso();
    }

    const ms = Date.parse(`${datePart}T${timePart}${offset}`);
    if (Number.isFinite(ms)) {
      return {
        resetAt: new Date(ms).toISOString(),
        resetAtRaw: raw,
        resetInSec: Math.max(0, Math.round((ms - nowMs) / 1000)),
      };
    }
  }

  return { resetAt: raw, resetAtRaw: raw, resetInSec: null };
}

export function parseQuotaOutput(raw, nowMs = Date.now()) {
  const clean = stripNoise(raw);
  if (!clean) {
    return {
      ok: false,
      plan: "",
      tier: "",
      authRequired: false,
      error: "Output agy usage kosong.",
      avgPercent: null,
      minPercent: null,
      buckets: [],
      raw: "",
    };
  }

  if (isAuthError(clean)) {
    return {
      ok: false,
      plan: "",
      tier: "",
      authRequired: true,
      error: clean.split("\n")[0] || "Akun belum login. Jalankan agy login.",
      avgPercent: null,
      minPercent: null,
      buckets: [],
      raw: clean,
    };
  }

  let plan = "";
  let tier = "";
  const buckets = [];

  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^quota:?$/i.test(line)) continue;

    const planMatch = line.match(/^(?:plan|tier)\s*:\s*(.+)$/i);
    if (planMatch) {
      const val = planMatch[1].trim();
      if (/^tier/i.test(line)) tier = val;
      else plan = val;
      continue;
    }

    // Standard agy tabular format: Model  Window  96%  2027-01-01 18:08 CST
    const parts = line.split(/\t+|\s{2,}/).map((s) => s.trim()).filter(Boolean);
    const pctIdx = parts.findIndex((p) => /^\d{1,3}%$/.test(p));
    if (pctIdx >= 1) {
      const model = parts[0];
      const windowLabel = pctIdx >= 2 ? parts.slice(1, pctIdx).join(" ") : "Quota";
      const percent = Math.max(0, Math.min(100, Number.parseInt(parts[pctIdx], 10)));
      const resetRaw = parts.slice(pctIdx + 1).join(" ");
      const reset = parseResetTimestamp(resetRaw, nowMs);
      buckets.push({
        model,
        label: windowLabel ? `${model} — ${windowLabel}` : model,
        window: windowLabel,
        percent,
        remainingPct: percent,
        resetAt: reset.resetAt,
        resetAtRaw: reset.resetAtRaw,
        resetInSec: reset.resetInSec,
      });
      continue;
    }

    // Fallback single-line regex with embedded percentage.
    const fb = line.match(/^(.+?)\s+(\d{1,3})%(?:\s+(.+))?$/);
    if (fb) {
      const label = fb[1].trim();
      const percent = Math.max(0, Math.min(100, Number.parseInt(fb[2], 10)));
      const reset = parseResetTimestamp(fb[3] || "", nowMs);
      buckets.push({
        model: label,
        label,
        window: "Quota",
        percent,
        remainingPct: percent,
        resetAt: reset.resetAt,
        resetAtRaw: reset.resetAtRaw,
        resetInSec: reset.resetInSec,
      });
    }
  }

  if (!buckets.length) {
    return {
      ok: false,
      plan,
      tier: tier || plan,
      authRequired: false,
      error: clean.slice(0, 1200),
      avgPercent: null,
      minPercent: null,
      buckets: [],
      raw: clean,
    };
  }

  const percents = buckets.map((b) => b.percent);
  const avgPercent = Math.round(percents.reduce((a, b) => a + b, 0) / percents.length);
  const minPercent = Math.min(...percents);

  return {
    ok: true,
    plan: plan || tier,
    tier: tier || plan,
    authRequired: false,
    error: "",
    avgPercent,
    minPercent,
    buckets,
    raw: clean,
  };
}

export function detectSubscriptionTier({
  cliTier = "",
  tokenTier = "",
  accountTier = "",
  accountTierSource = "",
  authMethod = "",
  buckets = [],
} = {}) {
  const rank = { "": 0, inferred: 1, auth_method: 2, vault: 3, token: 4, cli: 5, manual: 6 };
  const pickBest = (candidates) => {
    const valid = candidates.filter((c) => c && c.tier);
    if (!valid.length) return { tier: "", tierSource: "" };
    valid.sort((a, b) => (rank[b.tierSource] || 0) - (rank[a.tierSource] || 0));
    return valid[0];
  };

  const candidates = [];
  if (String(accountTier || "").trim()) {
    candidates.push({
      tier: String(accountTier).trim(),
      tierSource: String(accountTierSource || "vault").trim() || "vault",
    });
  }
  if (String(cliTier || "").trim()) {
    candidates.push({ tier: String(cliTier).trim(), tierSource: "cli" });
  }
  if (String(tokenTier || "").trim()) {
    candidates.push({ tier: String(tokenTier).trim(), tierSource: "token" });
  }
  const cleanAuth = String(authMethod || "").trim().toLowerCase();
  if (cleanAuth && cleanAuth !== "consumer") {
    candidates.push({ tier: "Business / Enterprise", tierSource: "auth_method" });
  }

  // Safe local heuristic strictly from official `agy usage` bucket structure:
  // Paid / Pro / Trial accounts carry both 5-hour AND weekly limits, while Starter/Free accounts carry weekly only.
  if (Array.isArray(buckets) && buckets.length > 0) {
    const winText = buckets.map((b) => String(b?.window || b?.label || "").toLowerCase());
    const hasFiveHour = winText.some((w) => /five\s*hour|5\s*hour|5\s*jam|\b5h\b/.test(w));
    const hasWeekly = winText.some((w) => /week|minggu/.test(w));
    if (hasFiveHour && hasWeekly) {
      candidates.push({ tier: "Pro / Berbayar (5j + Mingguan)", tierSource: "inferred" });
    } else if (hasWeekly && !hasFiveHour) {
      candidates.push({ tier: "Starter / Gratis (Mingguan)", tierSource: "inferred" });
    }
  }

  return pickBest(candidates);
}

export function createQuotaManager(config, accounts, opts = {}) {
  const execFn = typeof opts.execFn === "function" ? opts.execFn : execAgyCommand;
  const getTtlMs = typeof opts.getTtlMs === "function" ? opts.getTtlMs : () => config.quotaCacheTtlMs;
  const store = opts.store || null;
  const cache = new Map(); // accountId -> { data, fetchedAt }
  const inFlight = new Map(); // accountId -> Promise

  function hydrateCacheFromDisk() {
    if (!store || typeof store.readQuotaCache !== "function") return;
    try {
      const disk = store.readQuotaCache({ entries: {} });
      const entries = disk && typeof disk.entries === "object" && disk.entries ? disk.entries : {};
      for (const [id, rec] of Object.entries(entries)) {
        if (!rec || typeof rec !== "object" || !rec.data) continue;
        const fetchedAt = Number(rec.fetchedAt || (rec.data.updatedAt ? Date.parse(rec.data.updatedAt) : 0)) || 0;
        cache.set(id, { data: rec.data, fetchedAt });
      }
    } catch {}
  }

  function persistCacheToDisk() {
    if (!store || typeof store.writeQuotaCache !== "function") return;
    try {
      const entries = {};
      for (const [id, rec] of cache.entries()) {
        entries[id] = { data: rec.data, fetchedAt: rec.fetchedAt };
      }
      store.writeQuotaCache({ entries });
    } catch {}
  }

  hydrateCacheFromDisk();

  function setCacheEntry(accountId, data, fetchedAt = Date.now()) {
    cache.set(accountId, { data, fetchedAt });
    persistCacheToDisk();
  }

  async function fetchAccountQuota(account, { force = false } = {}) {
    const ttl = Math.max(5000, Number(getTtlMs()) || config.quotaCacheTtlMs);
    const cached = cache.get(account.id);
    if (!force && cached && (Date.now() - cached.fetchedAt) < ttl) {
      return { ...cached.data, stale: false };
    }

    if (inFlight.has(account.id)) {
      return inFlight.get(account.id);
    }

    const work = (async () => {
      if (!account.loggedIn) {
        const res = {
          accountId: account.id,
          label: account.label,
          email: account.email || "",
          enabled: account.enabled,
          status: account.status,
          ok: false,
          plan: account.tier || "",
          tier: account.tier || "",
          tierSource: account.tierSource || "",
          authMethod: account.authMethod || "",
          updatedAt: new Date().toISOString(),
          stale: false,
          error: "Akun belum login. Jalankan loginCommand terlebih dahulu.",
          avgPercent: null,
          minPercent: null,
          buckets: [],
        };
        setCacheEntry(account.id, res);
        return res;
      }

      const env = accounts.getAccountEnv(account.id) || { homeDir: config.defaultHome, isolated: false };
      const r = await execFn({
        agyBin: config.agyBin,
        args: ["--no-server", "usage"],
        env,
        timeoutMs: 25000,
      });

      const rawText = stripNoise(r.stdout) || stripNoise(r.stderr) || r.error;
      const parsed = parseQuotaOutput(rawText);
      const detected = detectSubscriptionTier({
        cliTier: parsed.plan || parsed.tier || "",
        accountTier: account.tier || "",
        accountTierSource: account.tierSource || "",
        authMethod: account.authMethod || "",
        buckets: parsed.buckets,
      });
      if (detected.tier && detected.tierSource && typeof accounts.setAccountTier === "function") {
        if (detected.tierSource !== "manual") {
          accounts.setAccountTier(account.id, detected.tier, detected.tierSource);
        }
      }

      const entry = {
        accountId: account.id,
        label: account.label,
        email: account.email || "",
        enabled: account.enabled,
        status: account.status,
        ok: r.ok && parsed.ok,
        plan: detected.tier || "",
        tier: detected.tier || "",
        tierSource: detected.tierSource || "",
        authMethod: account.authMethod || "",
        updatedAt: new Date().toISOString(),
        stale: false,
        error: r.ok && parsed.ok ? "" : (parsed.error || r.error || "Gagal membaca kuota AGY."),
        avgPercent: parsed.avgPercent,
        minPercent: parsed.minPercent,
        buckets: parsed.buckets,
      };
      setCacheEntry(account.id, entry);
      return entry;
    })().finally(() => {
      inFlight.delete(account.id);
    });

    inFlight.set(account.id, work);
    return work;
  }

  function getAccountQuotaCached(accountId) {
    const c = cache.get(accountId);
    if (!c) return null;
    const ttl = Math.max(5000, Number(getTtlMs()) || config.quotaCacheTtlMs);
    return {
      ...c.data,
      stale: (Date.now() - c.fetchedAt) >= ttl,
    };
  }

  function clearCache(accountId = null) {
    if (accountId) cache.delete(accountId);
    else cache.clear();
    persistCacheToDisk();
  }

  function summarize(items) {
    const enabledItems = items.filter((a) => a.enabled !== false);
    const disabledCount = items.length - enabledItems.length;
    const withDataAll = items.filter((a) => a.ok && typeof a.minPercent === "number");
    const withData = enabledItems.filter((a) => a.ok && typeof a.minPercent === "number");
    const avgPercent = withData.length
      ? Math.round(withData.reduce((s, a) => s + (a.avgPercent ?? a.minPercent), 0) / withData.length)
      : null;
    const minPercent = withData.length
      ? Math.min(...withData.map((a) => a.minPercent))
      : null;
    let healthyCount = 0;
    let warnCount = 0;
    let criticalCount = 0;
    for (const a of withData) {
      if (a.minPercent >= 50) healthyCount += 1;
      else if (a.minPercent >= 20) warnCount += 1;
      else criticalCount += 1;
    }
    return {
      totalAccounts: items.length,
      enabledAccounts: enabledItems.length,
      disabledAccounts: disabledCount,
      accountsWithData: withData.length,
      cachedTotalWithData: withDataAll.length,
      avgPercent,
      minPercent,
      healthyCount,
      warnCount,
      criticalCount,
    };
  }

  function buildCachedPlaceholder(acc) {
    const detected = detectSubscriptionTier({
      accountTier: acc.tier || "",
      accountTierSource: acc.tierSource || "",
      authMethod: acc.authMethod || "",
      buckets: [],
    });
    const disabled = acc.enabled === false;
    return {
      accountId: acc.id,
      label: acc.label,
      email: acc.email || "",
      enabled: acc.enabled,
      status: acc.status,
      ok: false,
      unchecked: true,
      skippedDisabled: disabled,
      plan: detected.tier || "",
      tier: detected.tier || "",
      tierSource: detected.tierSource || "",
      authMethod: acc.authMethod || "",
      updatedAt: null,
      stale: false,
      error: disabled
        ? ""
        : (acc.loggedIn ? "" : "Akun belum login."),
      avgPercent: null,
      minPercent: null,
      buckets: [],
    };
  }

  async function getQuotas({ force = false, accountId = null, cacheOnly = false, includeDisabled = false } = {}) {
    const allAccounts = accounts.listAccounts();
    let targets = [];
    let skippedDisabled = 0;

    if (!cacheOnly) {
      if (accountId) {
        const matched = allAccounts.filter((a) => a.id === accountId);
        if (includeDisabled) {
          targets = matched;
        } else {
          targets = matched.filter((a) => a.enabled !== false);
          skippedDisabled = matched.length - targets.length;
        }
      } else if (includeDisabled) {
        targets = allAccounts;
      } else {
        targets = allAccounts.filter((a) => a.enabled !== false);
        skippedDisabled = allAccounts.length - targets.length;
      }
    } else {
      skippedDisabled = allAccounts.filter((a) => a.enabled === false).length;
    }

    const results = targets.length
      ? await Promise.all(targets.map((acc) => fetchAccountQuota(acc, { force })))
      : [];

    // Return full account list merged with fresh target result(s).
    const freshById = new Map(results.map((r) => [r.accountId, r]));
    const fullList = allAccounts.map((acc) => {
      if (freshById.has(acc.id)) return freshById.get(acc.id);
      const cached = getAccountQuotaCached(acc.id);
      if (cached) {
        const detected = detectSubscriptionTier({
          cliTier: cached.tier || cached.plan || "",
          accountTier: acc.tier || "",
          accountTierSource: acc.tierSource || "",
          authMethod: acc.authMethod || "",
          buckets: cached.buckets || [],
        });
        return {
          ...cached,
          label: acc.label,
          email: acc.email || cached.email || "",
          enabled: acc.enabled,
          status: acc.status,
          skippedDisabled: acc.enabled === false,
          plan: detected.tier || cached.plan || "",
          tier: detected.tier || cached.tier || "",
          tierSource: detected.tierSource || cached.tierSource || "",
          authMethod: acc.authMethod || cached.authMethod || "",
        };
      }
      return buildCachedPlaceholder(acc);
    });

    const latestTs = fullList
      .map((a) => a.updatedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;

    return {
      ok: true,
      cacheOnly,
      refreshedCount: results.length,
      skippedDisabled,
      updatedAt: latestTs,
      summary: summarize(fullList),
      accounts: fullList,
    };
  }

  return {
    getQuotas,
    getAccountQuotaCached,
    clearCache,
    fetchAccountQuota,
  };
}
