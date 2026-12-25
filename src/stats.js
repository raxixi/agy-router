import crypto from "node:crypto";

const MAX_EVENTS = 2500;
const MAX_LOGS = 500;
const MAX_LATENCY_SAMPLES = 500;

function emptyTotals() {
  return {
    requests: 0,
    successes: 0,
    errors: 0,
    failovers: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheTokens: 0,
    totalTokens: 0,
    latencySumMs: 0,
    latencyCount: 0,
  };
}

function emptyStatsDoc() {
  return {
    totals: emptyTotals(),
    byDay: {},
    byHour: {},
    byModel: {},
    byAccount: {},
    byKey: {},
    latencySamples: [],
    events: [],
  };
}

function normalizeStatsDoc(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    totals: { ...emptyTotals(), ...(src.totals && typeof src.totals === "object" ? src.totals : {}) },
    byDay: src.byDay && typeof src.byDay === "object" ? src.byDay : {},
    byHour: src.byHour && typeof src.byHour === "object" ? src.byHour : {},
    byModel: src.byModel && typeof src.byModel === "object" ? src.byModel : {},
    byAccount: src.byAccount && typeof src.byAccount === "object" ? src.byAccount : {},
    byKey: src.byKey && typeof src.byKey === "object" ? src.byKey : {},
    latencySamples: Array.isArray(src.latencySamples) ? src.latencySamples : [],
    events: Array.isArray(src.events) ? src.events : [],
  };
}

function dayBucket(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function hourBucket(ts) {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  return `${dayBucket(ts)} ${h}:00`;
}

function formatSeriesLabel(bucket, isHourly) {
  if (isHourly) return bucket.slice(11, 16); // HH:00
  return bucket.slice(5); // MM-DD
}

function calcP95(samples) {
  const nums = samples.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
  if (!nums.length) return 0;
  nums.sort((a, b) => a - b);
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil(nums.length * 0.95) - 1));
  return Math.round(nums[idx]);
}

function getRangeStartMs(range, now = Date.now()) {
  const r = String(range || "24h").toLowerCase();
  if (r === "24h" || r === "24j") return now - 24 * 3600 * 1000;
  if (r === "7d" || r === "7h") return now - 7 * 86400 * 1000;
  if (r === "30d" || r === "30h") return now - 30 * 86400 * 1000;
  if (r === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  return 0;
}

function normalizeRangeName(range) {
  const r = String(range || "24h").toLowerCase();
  if (r === "24j" || r === "24h") return "24h";
  if (r === "7h" || r === "7d") return "7d";
  if (r === "30h" || r === "30d") return "30d";
  if (r === "today") return "today";
  return "all";
}

function bumpAggregate(map, key, extra, ev) {
  if (!map[key]) {
    map[key] = {
      ...extra,
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencySumMs: 0,
      latencyCount: 0,
    };
  }
  const slot = map[key];
  Object.assign(slot, extra);
  slot.requests += 1;
  if (!ev.ok) slot.errors += 1;
  slot.inputTokens += ev.inputTokens;
  slot.outputTokens += ev.outputTokens;
  slot.totalTokens += ev.totalTokens;
  if (ev.latencyMs > 0) {
    slot.latencySumMs += ev.latencyMs;
    slot.latencyCount += 1;
  }
  if (ev.ts) slot.lastUsedAt = new Date(ev.ts).toISOString();
}

export function createStatsManager(store) {
  function recordRequest(entry = {}, opts = {}) {
    const now = Number(entry.ts) || Date.now();
    const ok = entry.ok !== false;
    const inputTokens = Math.max(0, Number(entry.inputTokens || 0));
    const outputTokens = Math.max(0, Number(entry.outputTokens || 0));
    const thinkingTokens = Math.max(0, Number(entry.thinkingTokens || 0));
    const cacheTokens = Math.max(0, Number(entry.cacheTokens || 0));
    const totalTokens = Math.max(inputTokens + outputTokens, Number(entry.totalTokens || 0));
    const latencyMs = Math.max(0, Math.round(Number(entry.latencyMs || 0)));
    const attempts = Math.max(1, Number(entry.attempts || 1));
    const failover = entry.failover === true || attempts > 1;
    const model = String(entry.model || "unknown").slice(0, 100);
    const accountId = String(entry.accountId || "").slice(0, 64);
    const accountLabel = String(entry.accountLabel || accountId || "unknown").slice(0, 80);
    const keyId = String(entry.keyId || "").slice(0, 64);
    const keyName = String(entry.keyName || (keyId ? keyId : "unknown")).slice(0, 80);
    const keyPrefix = String(entry.keyPrefix || "").slice(0, 16);
    const status = Number.isFinite(Number(entry.status)) ? Number(entry.status) : (ok ? 200 : 500);
    const protocol = String(entry.protocol || "openai").slice(0, 24);
    const requestId = String(entry.requestId || crypto.randomBytes(6).toString("hex")).slice(0, 64);
    const error = ok ? "" : String(entry.error || "Error").slice(0, 400);

    const logItem = {
      id: `log_${crypto.randomBytes(6).toString("hex")}`,
      ts: new Date(now).toISOString(),
      tsMs: now,
      requestId,
      protocol,
      model,
      keyId,
      keyName,
      keyPrefix,
      accountId,
      accountLabel,
      failover,
      attempts,
      status,
      ok,
      latencyMs,
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheTokens,
      totalTokens,
      stream: entry.stream === true,
      estimated: entry.estimated === true,
      error,
    };

    if (opts.logPrompts === true) {
      if (entry.promptPreview) logItem.promptPreview = String(entry.promptPreview).slice(0, 240);
      if (entry.responsePreview) logItem.responsePreview = String(entry.responsePreview).slice(0, 240);
    }

    // Update bounded request logs ring buffer (newest first).
    const logsDb = store.readLogs({ logs: [] });
    const logs = Array.isArray(logsDb.logs) ? logsDb.logs : [];
    logs.unshift(logItem);
    store.writeLogs({ logs: logs.slice(0, MAX_LOGS) });

    // Update persistent statistics + compact rolling events.
    const doc = normalizeStatsDoc(store.readStats(emptyStatsDoc()));
    doc.totals.requests += 1;
    if (ok) doc.totals.successes += 1;
    else doc.totals.errors += 1;
    if (failover) doc.totals.failovers += 1;
    doc.totals.inputTokens += inputTokens;
    doc.totals.outputTokens += outputTokens;
    doc.totals.thinkingTokens += thinkingTokens;
    doc.totals.cacheTokens += cacheTokens;
    doc.totals.totalTokens += totalTokens;
    if (latencyMs > 0) {
      doc.totals.latencySumMs += latencyMs;
      doc.totals.latencyCount += 1;
      doc.latencySamples.push(latencyMs);
      if (doc.latencySamples.length > MAX_LATENCY_SAMPLES) {
        doc.latencySamples = doc.latencySamples.slice(-MAX_LATENCY_SAMPLES);
      }
    }

    const evCompact = {
      ts: now,
      ok,
      failover,
      model,
      accountId,
      accountLabel,
      keyId,
      keyName,
      keyPrefix,
      status,
      latencyMs,
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheTokens,
      totalTokens,
    };

    bumpAggregate(doc.byDay, dayBucket(now), { bucket: dayBucket(now) }, evCompact);
    bumpAggregate(doc.byHour, hourBucket(now), { bucket: hourBucket(now) }, evCompact);
    bumpAggregate(doc.byModel, model, { model }, evCompact);
    if (accountId) bumpAggregate(doc.byAccount, accountId, { accountId, label: accountLabel }, evCompact);
    if (keyId) bumpAggregate(doc.byKey, keyId, { keyId, name: keyName, prefix: keyPrefix }, evCompact);

    // Keep only recent 48h of hourly buckets to keep stats.json compact.
    const hourKeys = Object.keys(doc.byHour).sort();
    if (hourKeys.length > 72) {
      for (const oldKey of hourKeys.slice(0, hourKeys.length - 72)) {
        delete doc.byHour[oldKey];
      }
    }

    doc.events.push(evCompact);
    if (doc.events.length > MAX_EVENTS) {
      doc.events = doc.events.slice(-MAX_EVENTS);
    }

    store.writeStats(doc);
    return logItem;
  }

  function getStats(range = "24h") {
    const now = Date.now();
    const normRange = normalizeRangeName(range);
    const sinceMs = getRangeStartMs(normRange, now);
    const isHourly = normRange === "24h" || normRange === "today";
    const doc = normalizeStatsDoc(store.readStats(emptyStatsDoc()));
    const logsDb = store.readLogs({ logs: [] });
    const recentLogs = (Array.isArray(logsDb.logs) ? logsDb.logs : [])
      .filter((l) => !sinceMs || (Number(l.tsMs) || Date.parse(l.ts || "")) >= sinceMs)
      .slice(0, 50);

    const filtered = sinceMs
      ? doc.events.filter((e) => Number(e.ts || 0) >= sinceMs)
      : doc.events;

    let totalRequests = 0;
    let successRequests = 0;
    let errorRequests = 0;
    let failovers = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let cacheTokens = 0;
    let totalTokens = 0;
    let latencySum = 0;
    let latencyCount = 0;
    const latencies = [];

    const seriesMap = new Map();
    const modelMap = new Map();
    const accountMap = new Map();
    const keyMap = new Map();

    // Seed empty series buckets for clean charts.
    if (normRange === "24h") {
      for (let i = 23; i >= 0; i--) {
        const b = hourBucket(now - i * 3600 * 1000);
        seriesMap.set(b, { bucket: b, label: formatSeriesLabel(b, true), requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      }
    } else if (normRange === "7d" || normRange === "30d") {
      const days = normRange === "7d" ? 7 : 30;
      for (let i = days - 1; i >= 0; i--) {
        const b = dayBucket(now - i * 86400 * 1000);
        seriesMap.set(b, { bucket: b, label: formatSeriesLabel(b, false), requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      }
    }

    const useAllTimeRollup = normRange === "all" && doc.totals.requests > doc.events.length;

    if (useAllTimeRollup) {
      totalRequests = doc.totals.requests;
      successRequests = doc.totals.successes;
      errorRequests = doc.totals.errors;
      failovers = doc.totals.failovers;
      inputTokens = doc.totals.inputTokens;
      outputTokens = doc.totals.outputTokens;
      thinkingTokens = doc.totals.thinkingTokens;
      cacheTokens = doc.totals.cacheTokens;
      totalTokens = doc.totals.totalTokens;
      latencySum = doc.totals.latencySumMs;
      latencyCount = doc.totals.latencyCount;
      latencies.push(...doc.latencySamples);

      for (const [b, v] of Object.entries(doc.byDay)) {
        seriesMap.set(b, {
          bucket: b,
          label: formatSeriesLabel(b, false),
          requests: v.requests || 0,
          errors: v.errors || 0,
          inputTokens: v.inputTokens || 0,
          outputTokens: v.outputTokens || 0,
          totalTokens: v.totalTokens || 0,
        });
      }
      for (const [k, v] of Object.entries(doc.byModel)) {
        modelMap.set(k, { ...v });
      }
      for (const [k, v] of Object.entries(doc.byAccount)) {
        accountMap.set(k, { ...v });
      }
      for (const [k, v] of Object.entries(doc.byKey)) {
        keyMap.set(k, { ...v });
      }
    } else {
      for (const ev of filtered) {
        totalRequests += 1;
        if (ev.ok) successRequests += 1;
        else errorRequests += 1;
        if (ev.failover) failovers += 1;
        inputTokens += Number(ev.inputTokens || 0);
        outputTokens += Number(ev.outputTokens || 0);
        thinkingTokens += Number(ev.thinkingTokens || 0);
        cacheTokens += Number(ev.cacheTokens || 0);
        totalTokens += Number(ev.totalTokens || 0);
        if (ev.latencyMs > 0) {
          latencySum += ev.latencyMs;
          latencyCount += 1;
          latencies.push(ev.latencyMs);
        }

        const b = isHourly ? hourBucket(ev.ts) : dayBucket(ev.ts);
        if (!seriesMap.has(b)) {
          seriesMap.set(b, { bucket: b, label: formatSeriesLabel(b, isHourly), requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        }
        const sSlot = seriesMap.get(b);
        sSlot.requests += 1;
        if (!ev.ok) sSlot.errors += 1;
        sSlot.inputTokens += Number(ev.inputTokens || 0);
        sSlot.outputTokens += Number(ev.outputTokens || 0);
        sSlot.totalTokens += Number(ev.totalTokens || 0);

        const mKey = ev.model || "unknown";
        if (!modelMap.has(mKey)) modelMap.set(mKey, { model: mKey, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, latencySumMs: 0, latencyCount: 0 });
        const mm = modelMap.get(mKey);
        mm.requests += 1;
        if (!ev.ok) mm.errors += 1;
        mm.inputTokens += Number(ev.inputTokens || 0);
        mm.outputTokens += Number(ev.outputTokens || 0);
        mm.totalTokens += Number(ev.totalTokens || 0);
        if (ev.latencyMs > 0) { mm.latencySumMs += ev.latencyMs; mm.latencyCount += 1; }

        if (ev.accountId) {
          if (!accountMap.has(ev.accountId)) {
            accountMap.set(ev.accountId, { accountId: ev.accountId, label: ev.accountLabel || ev.accountId, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, latencySumMs: 0, latencyCount: 0 });
          }
          const am = accountMap.get(ev.accountId);
          am.label = ev.accountLabel || am.label;
          am.requests += 1;
          if (!ev.ok) am.errors += 1;
          am.inputTokens += Number(ev.inputTokens || 0);
          am.outputTokens += Number(ev.outputTokens || 0);
          am.totalTokens += Number(ev.totalTokens || 0);
          if (ev.latencyMs > 0) { am.latencySumMs += ev.latencyMs; am.latencyCount += 1; }
        }

        if (ev.keyId) {
          if (!keyMap.has(ev.keyId)) {
            keyMap.set(ev.keyId, { keyId: ev.keyId, name: ev.keyName || ev.keyId, prefix: ev.keyPrefix || "", requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, lastUsedAt: null });
          }
          const km = keyMap.get(ev.keyId);
          km.name = ev.keyName || km.name;
          if (ev.keyPrefix) km.prefix = ev.keyPrefix;
          km.requests += 1;
          if (!ev.ok) km.errors += 1;
          km.inputTokens += Number(ev.inputTokens || 0);
          km.outputTokens += Number(ev.outputTokens || 0);
          km.totalTokens += Number(ev.totalTokens || 0);
          const iso = new Date(ev.ts).toISOString();
          if (!km.lastUsedAt || iso > km.lastUsedAt) km.lastUsedAt = iso;
        }
      }
    }

    const finalizeRows = (rows) => rows.map(({ latencySumMs, latencyCount: lc, ...rest }) => ({
      ...rest,
      avgLatencyMs: lc > 0 ? Math.round(latencySumMs / lc) : 0,
    }));

    return {
      ok: true,
      range: normRange,
      summary: {
        totalRequests,
        successRequests,
        errorRequests,
        successRate: totalRequests > 0 ? Math.round((successRequests / totalRequests) * 1000) / 10 : 100,
        inputTokens,
        outputTokens,
        thinkingTokens,
        cacheTokens,
        totalTokens,
        avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
        p95LatencyMs: calcP95(latencies),
        failovers,
      },
      series: [...seriesMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
      byModel: finalizeRows([...modelMap.values()]).sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests),
      byAccount: finalizeRows([...accountMap.values()]).sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens),
      byKey: [...keyMap.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests),
      recent: recentLogs,
    };
  }

  function getLogs({ limit = 100, model = "", accountId = "", keyId = "", status = "" } = {}) {
    const logsDb = store.readLogs({ logs: [] });
    let items = Array.isArray(logsDb.logs) ? logsDb.logs : [];
    const maxLimit = Math.max(1, Math.min(MAX_LOGS, Number.parseInt(String(limit || 100), 10) || 100));

    if (model) {
      const m = String(model).toLowerCase();
      items = items.filter((l) => String(l.model || "").toLowerCase().includes(m));
    }
    if (accountId) {
      items = items.filter((l) => l.accountId === accountId);
    }
    if (keyId) {
      items = items.filter((l) => l.keyId === keyId);
    }
    if (status) {
      const s = String(status).toLowerCase();
      if (s === "ok" || s === "success") items = items.filter((l) => l.ok === true);
      else if (s === "error" || s === "err" || s === "fail") items = items.filter((l) => l.ok === false);
      else if (s === "failover") items = items.filter((l) => l.failover === true);
      else if (/^\d{3}$/.test(s)) items = items.filter((l) => String(l.status) === s);
    }

    return {
      ok: true,
      total: items.length,
      logs: items.slice(0, maxLimit).map(({ tsMs, ...rest }) => rest),
    };
  }

  function resetStats() {
    store.writeStats(emptyStatsDoc());
    store.writeLogs({ logs: [] });
    return { ok: true, message: "Statistik dan log request berhasil direset." };
  }

  return {
    recordRequest,
    getStats,
    getLogs,
    resetStats,
  };
}
