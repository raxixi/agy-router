/* AGY Router Dashboard JS
 * Vanilla ES2020+, zero dependencies, XSS-safe DOM escaping, event delegation.
 * Contract aligned with /opt/agy-router server API (#7).
 */
"use strict";

const THEME_KEY = "agyr_theme_v1";
const TAB_TITLES = {
  overview: "Ringkasan",
  quota: "Kuota Akun",
  stats: "Statistik & Log",
  keys: "API Keys & Endpoint",
  accounts: "Akun & Routing"
};
const SNIPPET_LABELS = {
  curlOpenai: "cURL (OpenAI)",
  curlAnthropic: "cURL (Anthropic)",
  pythonOpenai: "Python OpenAI SDK",
  customClient: "9Router / Custom Client",
  r4xassist: "R4xAssist (Android)"
};

const state = {
  tab: "overview",
  theme: "light",
  auth: { authRequired: false, authenticated: true, authMode: "loopback", warning: "" },
  overview: null,
  quotas: null,
  statsRange: "24h",
  chartMetric: "requests",
  stats: null,
  logs: [],
  keys: [],
  accounts: [],
  models: [],
  settings: null,
  snippets: null,
  snippetTab: "curlOpenai",
  confirmResolver: null,
  tickTimer: null,
  logFilterTimer: null,
  loading: {}
};

/* ---------- Utilities ---------- */
function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escWithLinks(value) {
  const safe = esc(value);
  return safe.replace(/https:\/\/[^\s<>"']+/g, (url) => {
    const clean = url.replace(/[.,;)]+$/, "");
    const tail = url.slice(clean.length);
    return `<a href="${clean}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;word-break:break-all">${clean}</a>${tail}`;
  });
}

function $(id) {
  return document.getElementById(id);
}

function icon(name, cls = "") {
  return `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${esc(name)}"/></svg>`;
}

function fmtNum(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return Math.round(num).toLocaleString("id-ID");
}

function fmtCompact(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "0 ms";
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} dtk`;
}

function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} hari ${h}j ${m}m`;
  if (h > 0) return `${h}j ${m}m`;
  if (m > 0) return `${m}m ${s % 60} dtk`;
  return `${s % 60} dtk`;
}

function fmtDateTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("id-ID", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"
  });
}

function fmtCountdown(iso) {
  if (!iso) return "-";
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return String(iso);
  const diffSec = Math.floor((target - Date.now()) / 1000);
  if (diffSec <= 0) return "sekarang";
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (d > 0) return `${d} hari ${h}j`;
  if (h > 0) return `${h}j ${m}m`;
  if (m > 0) return `${m}m ${s} dtk`;
  return `${s} dtk`;
}

function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "-";
  return `${Math.round(n)}%`;
}

function healthClass(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return "neutral";
  if (n > 50) return "ok";
  if (n > 20) return "warn";
  return "err";
}

function quotaFillClass(pct) {
  const h = healthClass(pct);
  return h === "ok" ? "fill-ok" : h === "warn" ? "fill-warn" : "fill-err";
}

function tierSourceLabel(src) {
  switch (String(src || "").trim()) {
    case "manual": return "Label manual";
    case "cli": return "Dari output agy CLI";
    case "token": return "Dari metadata token OAuth";
    case "vault": return "Dari metadata brankas akun";
    case "auth_method": return "Dari metode login akun";
    case "inferred": return "Terdeteksi dari struktur kuota agy usage";
    default: return "Langganan akun AGY";
  }
}

function renderPlanBadge(plan, source) {
  const p = String(plan || "").trim();
  if (!p) return "";
  const lower = p.toLowerCase();
  const cls = /starter|gratis|free/.test(lower)
    ? "badge-neutral"
    : /ultra|enterprise|business/.test(lower)
      ? "badge-ok"
      : "badge-primary";
  const prefix = source === "inferred" ? "~ " : "";
  return `<span class="badge ${cls}" title="${esc(tierSourceLabel(source))}">${esc(prefix + p)}</span>`;
}

function toast(message, isError = false) {
  const box = $("toast-container");
  if (!box) return;
  const el = document.createElement("div");
  el.className = `toast${isError ? " err" : ""}`;
  el.innerHTML = `${icon(isError ? "alert" : "check", "ico-sm")}<span>${esc(message)}</span>`;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(-4px)";
    el.style.transition = "opacity 160ms ease, transform 160ms ease";
    setTimeout(() => el.remove(), 180);
  }, isError ? 4200 : 2600);
}

async function copyText(text, label = "Teks") {
  const str = String(text ?? "");
  if (!str) {
    toast("Tidak ada teks untuk disalin", true);
    return;
  }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
    } else {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    toast(label ? `${label} disalin` : "Disalin ke clipboard");
  } catch (_) {
    toast("Gagal menyalin ke clipboard", true);
  }
}

/* ---------- API Helper ---------- */
async function apiFetch(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  const init = {
    method: options.method || "GET",
    credentials: "same-origin",
    headers
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  let data = null;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    try { data = await res.json(); } catch (_) { data = null; }
  } else {
    const txt = await res.text().catch(() => "");
    data = { ok: res.ok, raw: txt };
  }
  if (res.status === 401 && path !== "/api/auth/login" && path !== "/api/auth/status") {
    state.auth.authRequired = true;
    state.auth.authenticated = false;
    showAuthGate();
    throw new Error((data && (data.error?.message || data.error)) || "Autentikasi admin diperlukan");
  }
  if (!res.ok) {
    const msg = (data && (typeof data.error === "string" ? data.error : data.error?.message || data.message)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------- Theme ---------- */
function applyTheme(theme) {
  const dark = theme === "charcoal";
  state.theme = dark ? "charcoal" : "light";
  if (dark) {
    document.documentElement.setAttribute("data-theme", "charcoal");
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  try { localStorage.setItem(THEME_KEY, state.theme); } catch (_) {}
  const meta = $("meta-theme-color");
  if (meta) meta.setAttribute("content", dark ? "#0d0f12" : "#ffffff");
  const iconHref = dark ? "#i-sun" : "#i-moon";
  const sbUse = $("sb-theme-icon")?.querySelector("use");
  if (sbUse) sbUse.setAttribute("href", iconHref);
  const mobUse = $("mob-theme-icon")?.querySelector("use");
  if (mobUse) mobUse.setAttribute("href", iconHref);
  const sbLabel = $("sb-theme-label");
  if (sbLabel) sbLabel.textContent = dark ? "Mode Terang" : "Mode Gelap";
}

function initTheme() {
  let saved = "light";
  try { saved = localStorage.getItem(THEME_KEY) || "light"; } catch (_) {}
  applyTheme(saved);
}

/* ---------- Modals ---------- */
function openModal(id) {
  const el = $(id);
  if (el) el.classList.remove("hidden");
}

function closeModal(id) {
  const el = $(id);
  if (el) el.classList.add("hidden");
  if (id === "modal-login-cmd") {
    const activeId = $("mlc-account-id")?.value;
    if (activeId) {
      apiFetch(`/api/accounts/${encodeURIComponent(activeId)}/login/cancel`, { method: "POST", body: {} }).catch(() => {});
    }
    $("mlc-account-id").value = "";
  }
  if (id === "modal-confirm" && state.confirmResolver) {
    const r = state.confirmResolver;
    state.confirmResolver = null;
    r(false);
  }
}

function confirmDialog({ title, message, okLabel = "Lanjutkan", danger = true }) {
  $("mc-title").textContent = title || "Konfirmasi";
  $("mc-message").textContent = message || "";
  const okBtn = $("mc-ok-btn");
  okBtn.textContent = okLabel;
  okBtn.className = `btn btn-sm ${danger ? "btn-err" : "btn-pri"}`;
  openModal("modal-confirm");
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
  });
}

/* ---------- Auth Gate ---------- */
function showAuthGate() {
  $("login-screen").classList.remove("hidden");
  $("app-shell").classList.add("hidden");
  const inp = $("login-key-input");
  if (inp) setTimeout(() => inp.focus(), 50);
}

function showAppShell() {
  $("login-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  const showLogout = Boolean(state.auth.authRequired);
  $("sb-logout-btn")?.classList.toggle("hidden", !showLogout);
  $("mob-logout-btn")?.classList.toggle("hidden", !showLogout);
  const warnBanner = $("auth-warning-banner");
  const warnText = $("auth-warning-text");
  if (state.auth.warning) {
    warnBanner.classList.remove("hidden");
    warnText.textContent = state.auth.warning;
  } else {
    warnBanner.classList.add("hidden");
  }
}

async function checkAuthAndBoot() {
  try {
    const auth = await apiFetch("/api/auth/status");
    state.auth = auth || {};
    if (auth.authRequired && !auth.authenticated) {
      showAuthGate();
      return;
    }
    showAppShell();
    await loadTabData(state.tab);
    startCountdownTicker();
  } catch (err) {
    setSidebarStatus("err", "Server tidak merespons");
    showAppShell();
    toast(`Gagal terhubung: ${err.message}`, true);
  }
}

function setSidebarStatus(level, text) {
  const dot = $("sb-status-dot");
  const lbl = $("sb-status-text");
  if (dot) dot.className = `status-dot ${level || ""}`;
  if (lbl) lbl.textContent = text;
}

/* ---------- Navigation ---------- */
function switchTab(tab, opts = {}) {
  if (tab === "quota") tab = "accounts";
  if (!TAB_TITLES[tab]) tab = "overview";
  state.tab = tab;
  document.querySelectorAll("[data-panel]").forEach((p) => {
    p.classList.toggle("hidden", p.getAttribute("data-panel") !== tab);
  });
  document.querySelectorAll(".nav-item, .bottom-nav-item").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-tab") === tab);
  });
  const mt = $("mobile-page-title");
  if (mt) mt.textContent = TAB_TITLES[tab];
  if (opts.snippetTab) {
    state.snippetTab = opts.snippetTab;
  }
  loadTabData(tab);
  window.scrollTo({ top: 0, behavior: "auto" });
}

async function loadTabData(tab) {
  if (tab === "overview") return loadOverview();
  if (tab === "quota") return loadTabData("accounts");
  if (tab === "stats") return Promise.all([loadStats(), loadLogs(), ensureMetaLists()]);
  if (tab === "keys") return Promise.all([loadKeys(), loadSnippets(), ensureMetaLists()]);
  if (tab === "accounts") return Promise.all([loadAccounts(), loadQuotas(false), loadSettings()]);
}

async function ensureMetaLists() {
  const tasks = [];
  if (!state.models.length) tasks.push(loadModels().catch(() => {}));
  if (!state.accounts.length) tasks.push(loadAccounts().catch(() => {}));
  if (!state.keys.length) tasks.push(loadKeys().catch(() => {}));
  await Promise.all(tasks);
}

/* ---------- Endpoints Helper ---------- */
function getEffectiveBaseUrl() {
  const pub = state.settings?.publicBaseUrl || state.overview?.baseUrl || state.snippets?.baseUrl;
  if (pub && typeof pub === "string" && pub.startsWith("http")) return pub.replace(/\/+$/, "");
  return window.location.origin.replace(/\/+$/, "");
}

function getOpenAiBaseUrl() {
  if (state.snippets?.openaiBaseUrl) return state.snippets.openaiBaseUrl;
  return `${getEffectiveBaseUrl()}/v1`;
}

function getAnthropicEndpoint() {
  if (state.snippets?.anthropicEndpoint) return state.snippets.anthropicEndpoint;
  return `${getEffectiveBaseUrl()}/v1/messages`;
}

/* ---------- TAB 1: Overview ---------- */
async function loadOverview() {
  try {
    const d = await apiFetch("/api/overview");
    state.overview = d;
    if (d.auth) {
      state.auth = Object.assign({}, state.auth, d.auth);
      showAppShell();
    }
    const verLabel = d.version ? `v${d.version}` : "v1.0";
    $("sb-version").textContent = verLabel;
    if ($("mob-version")) $("mob-version").textContent = verLabel;
    $("sb-agy-version").textContent = d.agyVersion ? `agy ${d.agyVersion}` : "agy CLI";
    $("ov-strategy-badge").textContent = `Strategi: ${d.routingStrategy || "-"}`;
    if ($("ov-agy-badge")) $("ov-agy-badge").textContent = `agy ${d.agyVersion || "-"}`;

    const st = d.stats || {};
    const q = d.quotas || {};
    const ac = d.accounts || {};

    $("ov-kpi-req").textContent = fmtNum(st.totalRequests || 0);
    $("ov-kpi-req-sub").textContent = `${fmtNum(st.successRequests || 0)} sukses · ${fmtNum(st.errorRequests || 0)} error (${st.range || "24j"})`;
    $("ov-kpi-tok").textContent = fmtCompact(st.totalTokens || 0);
    $("ov-kpi-tok-sub").textContent = `${fmtCompact(st.inputTokens || 0)} in / ${fmtCompact(st.outputTokens || 0)} out`;
    $("ov-kpi-lat").textContent = fmtMs(st.avgLatencyMs || 0);
    $("ov-kpi-lat-sub").textContent = `P95: ${fmtMs(st.p95LatencyMs || 0)}`;

    const avgQ = q.avgPercent;
    const kpiQ = $("ov-kpi-quota");
    kpiQ.textContent = Number.isFinite(Number(avgQ)) ? fmtPct(avgQ) : "-";
    kpiQ.className = `kpi-value ${healthClass(avgQ) === "neutral" ? "" : healthClass(avgQ)}`;
    $("ov-kpi-quota-sub").textContent = q.accountsWithData ? `${q.accountsWithData} akun terpantau` : "Belum dicek";

    $("ov-openai-url").textContent = getOpenAiBaseUrl();
    $("ov-anthropic-url").textContent = getAnthropicEndpoint();
    $("ov-meta-uptime").textContent = `Uptime: ${fmtUptime(d.uptimeSec)}`;
    $("ov-meta-accounts").textContent = `${ac.eligible ?? ac.enabled ?? 0}/${ac.total ?? 0} akun siap${ac.coolingDown ? ` · ${ac.coolingDown} cooldown` : ""}`;
    $("ov-meta-keys").textContent = `${st.activeKeys ?? 0} API key aktif`;

    const nbQ = $("nav-quota-badge");
    if (nbQ && Number.isFinite(Number(avgQ))) {
      nbQ.textContent = fmtPct(avgQ);
      nbQ.classList.remove("hidden");
    }
    const nbA = $("nav-acct-badge");
    if (nbA && Number.isFinite(Number(ac.total))) {
      nbA.textContent = String(ac.total);
      nbA.classList.remove("hidden");
    }

    setSidebarStatus(
      (ac.eligible ?? ac.enabled ?? 0) > 0 ? "ok" : "warn",
      (ac.eligible ?? ac.enabled ?? 0) > 0 ? `Online · ${ac.eligible ?? ac.enabled} akun siap` : "Perlu cek akun"
    );

    renderOverviewQuotas(q.items || []);
    renderOverviewActivity(d.recentLogs || []);
  } catch (err) {
    setSidebarStatus("err", "Gagal memuat data");
    toast(`Gagal memuat ringkasan: ${err.message}`, true);
  }
}

function renderOverviewQuotas(items) {
  const box = $("ov-quota-summary");
  if (!box) return;
  if (!box) return;
  if (!items.length) {
    box.innerHTML = `<div class="empty-state">${icon("gauge", "ico-lg")}<span>Belum ada data kuota. Buka tab Kuota lalu klik Refresh Aktif.</span></div>`;
    return;
  }
  const ordered = [...items].sort((a, b) => Number(b.enabled !== false) - Number(a.enabled !== false));
  box.innerHTML = ordered.slice(0, 5).map((item) => {
    const enabled = item.enabled !== false;
    const pct = item.avgPercent ?? item.minPercent ?? item.percent;
    const hasPct = Number.isFinite(Number(pct));
    const pctVal = hasPct ? Math.max(0, Math.min(100, Number(pct))) : 0;
    const fill = quotaFillClass(pct);
    const label = item.label || item.accountId || "Akun";
    const sub = item.email || item.plan || item.tier || (item.error ? item.error : !enabled ? "Nonaktif · dilewati" : item.unchecked ? "Belum dicek" : item.status || "");
    return `
      <div class="stack-sm" style="gap:5px;padding:8px 10px;border-radius:12px;background:var(--md-surf-low);border:1px solid var(--md-outline);${enabled ? "" : "opacity:0.68"}">
        <div class="row-between" style="flex-wrap:nowrap;gap:8px">
          <div class="truncate" style="min-width:0">
            <span style="font-size:12.5px;font-weight:600">${esc(label)}</span>
            ${item.plan || item.tier ? ` <span class="text-sub" style="font-size:11px">[${esc(item.plan || item.tier)}]</span>` : ""}
            ${sub ? `<span class="text-sub" style="margin-left:6px">${esc(sub)}</span>` : ""}
          </div>
          <span class="mono" style="font-size:12px;font-weight:700;flex-shrink:0">${hasPct ? fmtPct(pct) : (!enabled ? "OFF" : "-")}</span>
        </div>
        <div class="progress-track thin">
          <div class="progress-fill ${item.error ? "fill-err" : fill}" style="width:${hasPct ? pctVal : 0}%"></div>
        </div>
        ${Array.isArray(item.buckets) && item.buckets.length ? `
          <div class="quota-bucket-list" style="margin-top:6px">
            ${item.buckets.map((b) => {
              const bp = Number.isFinite(Number(b.percent)) ? Math.max(0, Math.min(100, Number(b.percent))) : 0;
              const bFill = quotaFillClass(bp);
              const bLabel = b.label || b.model || b.window || "Model";
              return `
                <div class="quota-bucket" style="padding:6px 8px">
                  <div class="quota-bucket-top">
                    <span class="quota-bucket-label">${esc(bLabel)}</span>
                    <span class="quota-pct mono">${fmtPct(bp)}</span>
                  </div>
                  <div class="progress-track thin">
                    <div class="progress-fill ${bFill}" style="width:${bp}%"></div>
                  </div>
                </div>`;
            }).join("")}
          </div>` : ""}
      </div>`;
  }).join("");
}

function renderOverviewActivity(logs) {
  const box = $("ov-recent-activity");
  if (!box) return;
  if (!logs.length) {
    box.innerHTML = `<div class="empty-state">${icon("activity", "ico-lg")}<span>Belum ada request masuk.</span></div>`;
    return;
  }
  box.innerHTML = logs.slice(0, 6).map((ev) => {
    const ok = ev.ok !== false && Number(ev.status || 200) < 400;
    return `
      <div class="activity-row">
        <div class="activity-left">
          <span class="badge ${ok ? "badge-ok" : "badge-err"}" style="font-size:10px;padding:2px 7px">${ok ? "OK" : esc(ev.status || "ERR")}</span>
          <div class="activity-main">
            <div class="activity-title mono">${esc(ev.model || "-")}</div>
            <div class="activity-meta">${esc(ev.accountLabel || ev.accountId || "-")}${ev.keyName ? ` · ${esc(ev.keyName)}` : ""}${ev.failover ? " · failover" : ""}</div>
          </div>
        </div>
        <div class="activity-right">
          <div>${fmtCompact(ev.totalTokens || 0)} tok</div>
          <div>${fmtMs(ev.latencyMs || 0)}</div>
        </div>
      </div>`;
  }).join("");
}

/* ---------- TAB 2: Quotas ---------- */
async function loadQuotas(forceRefresh = false) {
  const list = $("quota-accounts-list");
  const btn = $("btn-refresh-all-quotas");
  if (forceRefresh && btn) {
    btn.disabled = true;
    btn.querySelector("svg")?.classList.add("is-spinning");
  }
  try {
    const d = forceRefresh
      ? await apiFetch("/api/quotas/refresh", { method: "POST", body: {} })
      : await apiFetch("/api/quotas");
    state.quotas = d;
    renderQuotas(d);
    if (forceRefresh) {
      const ref = Number(d.refreshedCount || 0);
      const skip = Number(d.skippedDisabled || 0);
      toast(
        skip > 0
          ? `Kuota ${ref} akun aktif diperbarui (${skip} nonaktif dilewati)`
          : `Kuota ${ref} akun aktif diperbarui`
      );
    }
  } catch (err) {
    if (list) list.innerHTML = `<div class="card notice notice-err">${icon("alert")}<span>Gagal memuat kuota: ${esc(err.message)}</span></div>`;
    toast(`Gagal memuat kuota: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.querySelector("svg")?.classList.remove("is-spinning");
    }
  }
}

async function refreshSingleQuota(accountId, btnEl) {
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.querySelector("svg")?.classList.add("is-spinning");
  }
  try {
    const d = await apiFetch("/api/quotas/refresh", { method: "POST", body: { accountId } });
    state.quotas = d;
    renderQuotas(d);
    if (Number(d.skippedDisabled || 0) > 0 && Number(d.refreshedCount || 0) === 0) {
      toast("Akun nonaktif dilewati. Aktifkan dulu untuk memuat kuota.", true);
    } else {
      toast("Kuota akun diperbarui");
    }
  } catch (err) {
    toast(`Gagal refresh kuota: ${err.message}`, true);
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.querySelector("svg")?.classList.remove("is-spinning");
    }
  }
}

function renderQuotaAccountCard(acct) {
  const enabled = acct.enabled !== false;
  const unchecked = Boolean(acct.unchecked && !acct.updatedAt);
  const statusBadge = !enabled
    ? `<span class="badge badge-neutral">Nonaktif · tidak dimuat</span>`
    : acct.ok
      ? `<span class="badge badge-ok">Aktif</span>`
      : unchecked
        ? `<span class="badge badge-neutral">Belum dicek</span>`
        : `<span class="badge badge-err">Error</span>`;
  const planBadge = renderPlanBadge(acct.plan || acct.tier, acct.tierSource);
  const buckets = Array.isArray(acct.buckets) ? acct.buckets : [];
  const avgPct = acct.avgPercent;

  return `
    <div class="quota-account-card" style="${enabled ? "" : "opacity:0.78;border-style:dashed"}">
      <div class="quota-account-head">
        <div style="min-width:0;flex:1">
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <strong style="font-size:14.5px">${esc(acct.label || acct.accountId)}</strong>
            ${statusBadge}
            ${planBadge}
            ${acct.stale && acct.updatedAt ? `<span class="badge badge-warn">Cache</span>` : ""}
          </div>
          <div class="text-sub mt-1">
            <span class="mono">${esc(acct.accountId)}</span>
            ${acct.email ? ` · ${esc(acct.email)}` : ""}
            ${Number.isFinite(Number(avgPct)) ? ` · Rata-rata <strong class="mono">${fmtPct(avgPct)}</strong>` : ""}
            ${acct.updatedAt ? ` · Cek ${esc(fmtDateTime(acct.updatedAt))}` : ""}
          </div>
        </div>
        <button type="button" class="btn btn-tonal btn-xs" data-action="refresh-quota" data-account-id="${esc(acct.accountId)}" ${enabled ? "" : `disabled title="Akun nonaktif — aktifkan dulu di tab Akun & Routing"`}>
          ${icon("refresh", "ico-sm")}
          <span>${enabled ? "Refresh" : "Nonaktif"}</span>
        </button>
      </div>

      ${acct.error ? `<div class="notice notice-err" style="align-items:flex-start">${icon("alert", "ico-sm")}<span style="white-space:pre-wrap;word-break:break-word">${escWithLinks(acct.error)}</span></div>` : ""}

      ${!buckets.length
        ? `<div class="text-sub" style="padding:4px 0">${
            !enabled
              ? "Dilewati otomatis saat membuka halaman kuota atau Refresh Aktif."
              : unchecked
                ? "Belum ada cache kuota. Klik Refresh untuk membaca kuota akun ini."
                : "Tidak ada detail bucket kuota untuk akun ini."
          }</div>`
        : `<div class="quota-bucket-list">
            ${buckets.map((b) => {
              const rawPct = b.percent ?? b.remainingPct;
              const pct = Number.isFinite(Number(rawPct)) ? Math.max(0, Math.min(100, Number(rawPct))) : 0;
              const hc = healthClass(pct);
              const rawWin = String(b.window || b.label || "").trim();
              const winLower = rawWin.toLowerCase();
              const winLabel = /week|minggu/.test(winLower)
                ? "Mingguan"
                : /five\s*hour|5\s*hour|5\s*jam/.test(winLower)
                  ? "5 Jam"
                  : (rawWin || "Kuota");
              const resetAttr = b.resetAt ? `data-reset-at="${esc(b.resetAt)}"` : "";
              const resetText = b.resetAt ? `Reset ${fmtCountdown(b.resetAt)}` : (b.resetInSec ? `Reset ${fmtCountdown(new Date(Date.now() + b.resetInSec * 1000).toISOString())}` : "Reset: -");
              return `
                <div class="quota-bucket">
                  <div class="quota-bucket-top">
                    <span class="quota-bucket-label" title="${esc(winLabel)}">${esc(winLabel)}</span>
                    <span class="quota-pct" style="color:var(${hc === "ok" ? "--md-ok" : hc === "warn" ? "--md-warn" : "--md-err-text"})">${Number.isFinite(Number(rawPct)) ? fmtPct(pct) : "-"}</span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill ${quotaFillClass(pct)}" style="width:${pct}%"></div>
                  </div>
                  <div class="quota-bucket-meta">
                    <span class="truncate mono" title="${esc(b.model || "")}">${esc(b.model || "Umum")}</span>
                    <span class="mono" style="flex-shrink:0" ${resetAttr} title="${esc(b.resetAt ? fmtDateTime(b.resetAt) : "")}">${esc(resetText)}</span>
                  </div>
                </div>`;
            }).join("")}
          </div>`}
    </div>`;
}

function renderQuotas(d) {
  const sum = d.summary || {};
  const accounts = d.accounts || [];
  const enabledAccounts = accounts.filter((a) => a.enabled !== false);
  const disabledAccounts = accounts.filter((a) => a.enabled === false);

  if ($("quota-updated-at")) $("quota-updated-at").textContent = d.updatedAt ? `Cache: ${fmtDateTime(d.updatedAt)}` : "Belum dicek";
  if ($("q-sum-total")) $("q-sum-total").textContent = fmtNum(sum.enabledAccounts ?? enabledAccounts.length);
  if ($("q-sum-data")) $("q-sum-data").textContent = `${fmtNum(sum.accountsWithData ?? 0)} aktif tercek · ${fmtNum(sum.disabledAccounts ?? disabledAccounts.length)} nonaktif`;

  const avg = sum.avgPercent;
  const avgEl = $("q-sum-avg");
  if (avgEl) {
    avgEl.textContent = Number.isFinite(Number(avg)) ? fmtPct(avg) : "-";
    avgEl.className = `kpi-value ${healthClass(avg) === "neutral" ? "" : healthClass(avg)}`;
  }
  if ($("q-sum-min")) $("q-sum-min").textContent = `Terendah: ${Number.isFinite(Number(sum.minPercent)) ? fmtPct(sum.minPercent) : "-"}`;
  if ($("q-sum-healthy")) $("q-sum-healthy").textContent = fmtNum(sum.healthyCount ?? 0);
  const lowTotal = Number(sum.warnCount || 0) + Number(sum.criticalCount || 0);
  const lowEl = $("q-sum-low");
  if (lowEl) {
    lowEl.textContent = fmtNum(lowTotal);
    lowEl.className = `kpi-value ${Number(sum.criticalCount || 0) > 0 ? "err" : lowTotal > 0 ? "warn" : ""}`;
  }

  const nbQ = $("nav-quota-badge");
  if (nbQ) {
    if (Number.isFinite(Number(avg))) {
      nbQ.textContent = fmtPct(avg);
      nbQ.classList.remove("hidden");
    } else {
      nbQ.classList.add("hidden");
    }
  }

  const list = $("quota-accounts-list");
  if (!list) {
    renderAccounts();
    return;
  }
  if (!accounts.length) {
    list.innerHTML = `<div class="card empty-state">${icon("users", "ico-lg")}<span>Belum ada akun terdaftar. Tambahkan di tab Akun &amp; Routing.</span></div>`;
    return;
  }

  const activeHtml = enabledAccounts.length
    ? enabledAccounts.map(renderQuotaAccountCard).join("")
    : `<div class="card empty-state">${icon("info", "ico-lg")}<span>Tidak ada akun aktif. Aktifkan akun di tab Akun &amp; Routing.</span></div>`;

  const disabledHtml = disabledAccounts.length
    ? `<details class="stack-sm" style="margin-top:4px" ${enabledAccounts.length === 0 ? "open" : ""}>
        <summary class="text-sub" style="cursor:pointer;user-select:none;padding:8px 2px;font-weight:600">
          Akun Nonaktif (${disabledAccounts.length}) — dilewati otomatis &amp; tidak dimuat
        </summary>
        <div class="stack" style="margin-top:8px">
          ${disabledAccounts.map(renderQuotaAccountCard).join("")}
        </div>
      </details>`
    : "";

  list.innerHTML = activeHtml + disabledHtml;
}

function startCountdownTicker() {
  if (state.tickTimer) clearInterval(state.tickTimer);
  state.tickTimer = setInterval(() => {
    if (state.tab !== "quota") return;
    document.querySelectorAll("[data-reset-at]").forEach((el) => {
      const iso = el.getAttribute("data-reset-at");
      if (iso) el.textContent = `Reset ${fmtCountdown(iso)}`;
    });
  }, 1000);
}

/* ---------- TAB 3: Statistics & Logs ---------- */
async function loadStats() {
  try {
    const d = await apiFetch(`/api/stats?range=${encodeURIComponent(state.statsRange)}`);
    state.stats = d;
    renderStats(d);
  } catch (err) {
    toast(`Gagal memuat statistik: ${err.message}`, true);
  }
}

function renderStats(d) {
  const s = d.summary || {};
  $("st-req").textContent = fmtNum(s.totalRequests || 0);
  const rate = Number.isFinite(Number(s.successRate)) ? `${Number(s.successRate).toFixed(1)}%` : (s.totalRequests ? `${((s.successRequests / s.totalRequests) * 100).toFixed(1)}%` : "0%");
  $("st-req-sub").textContent = `${rate} sukses (${fmtNum(s.successRequests || 0)} ok)`;
  $("st-tok").textContent = fmtCompact(s.totalTokens || 0);
  $("st-tok-sub").textContent = `${fmtCompact(s.inputTokens || 0)} in / ${fmtCompact(s.outputTokens || 0)} out`;
  $("st-lat").textContent = fmtMs(s.avgLatencyMs || 0);
  $("st-lat-sub").textContent = `P95: ${fmtMs(s.p95LatencyMs || 0)}`;
  $("st-failover").textContent = fmtNum(s.failovers || 0);
  $("st-err-sub").textContent = `${fmtNum(s.errorRequests || 0)} request error`;

  renderStatsChart(d.series || []);
  renderBreakdownTable("st-by-model", d.byModel || [], "model", "Model");
  renderBreakdownTable("st-by-account", d.byAccount || [], "label", "Akun", "accountId");
  renderBreakdownTable("st-by-key", d.byKey || [], "name", "API Key", "prefix");

  populateLogFilterDropdowns(d);
}

function renderStatsChart(series) {
  const wrap = $("st-chart-wrap");
  if (!wrap) return;
  if (!series.length) {
    wrap.innerHTML = `<div class="empty-state">${icon("bar-chart", "ico-lg")}<span>Belum ada data pada rentang waktu ini.</span></div>`;
    return;
  }
  const metric = state.chartMetric;
  const values = series.map((pt) => Number(metric === "tokens" ? (pt.totalTokens || 0) : (pt.requests || 0)));
  const rawMax = Math.max(1, ...values);
  const maxVal = niceChartMax(rawMax);

  const W = 760;
  const H = 220;
  const padL = 48;
  const padR = 14;
  const padT = 16;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const ticks = 4;
  let gridSvg = "";
  for (let i = 0; i <= ticks; i++) {
    const val = (maxVal / ticks) * i;
    const y = padT + plotH - (val / maxVal) * plotH;
    gridSvg += `<line class="chart-grid-line" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"/>`;
    gridSvg += `<text class="chart-axis-text" x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtCompact(val))}</text>`;
  }

  const labelStep = Math.max(1, Math.ceil(series.length / 8));
  let xLabelsSvg = "";
  let dataSvg = "";

  if (metric === "requests") {
    const slotW = plotW / series.length;
    const barW = Math.max(4, Math.min(34, slotW * 0.68));
    series.forEach((pt, idx) => {
      const val = values[idx];
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const h = Math.max(val > 0 ? 2 : 0, (val / maxVal) * plotH);
      const y = padT + plotH - h;
      const tip = `${pt.label || pt.bucket}: ${fmtNum(pt.requests || 0)} req · ${fmtNum(pt.errors || 0)} err · ${fmtCompact(pt.totalTokens || 0)} tok`;
      dataSvg += `<rect class="chart-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" data-tip="${esc(tip)}"/>`;
      if (idx % labelStep === 0 || idx === series.length - 1) {
        const lx = x + barW / 2;
        xLabelsSvg += `<text class="chart-axis-text" x="${lx.toFixed(1)}" y="${H - 10}" text-anchor="middle">${esc(pt.label || pt.bucket || "")}</text>`;
      }
    });
  } else {
    const pts = series.map((pt, idx) => {
      const x = series.length === 1 ? padL + plotW / 2 : padL + (idx / (series.length - 1)) * plotW;
      const y = padT + plotH - (values[idx] / maxVal) * plotH;
      return { x, y, pt, val: values[idx] };
    });
    const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
    dataSvg += `<path class="chart-area" d="${areaD}"/>`;
    dataSvg += `<path class="chart-line" d="${lineD}"/>`;
    pts.forEach((p, idx) => {
      const tip = `${p.pt.label || p.pt.bucket}: ${fmtNum(p.pt.totalTokens || 0)} tok (${fmtNum(p.pt.inputTokens || 0)} in / ${fmtNum(p.pt.outputTokens || 0)} out)`;
      dataSvg += `<circle class="chart-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" data-tip="${esc(tip)}"/>`;
      if (idx % labelStep === 0 || idx === pts.length - 1) {
        xLabelsSvg += `<text class="chart-axis-text" x="${p.x.toFixed(1)}" y="${H - 10}" text-anchor="middle">${esc(p.pt.label || p.pt.bucket || "")}</text>`;
      }
    });
  }

  wrap.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Grafik tren pemakaian">
      ${gridSvg}
      ${dataSvg}
      ${xLabelsSvg}
    </svg>
    <div id="chart-tooltip" class="chart-tooltip hidden"></div>`;

  const tipEl = wrap.querySelector("#chart-tooltip");
  wrap.querySelectorAll("[data-tip]").forEach((node) => {
    node.addEventListener("mouseenter", () => {
      if (!tipEl) return;
      tipEl.textContent = node.getAttribute("data-tip") || "";
      tipEl.classList.remove("hidden");
    });
    node.addEventListener("mousemove", (e) => {
      if (!tipEl) return;
      const rect = wrap.getBoundingClientRect();
      tipEl.style.left = `${e.clientX - rect.left + wrap.scrollLeft}px`;
      tipEl.style.top = `${e.clientY - rect.top}px`;
    });
    node.addEventListener("mouseleave", () => {
      if (tipEl) tipEl.classList.add("hidden");
    });
  });
}

function niceChartMax(n) {
  if (n <= 5) return 5;
  const pow = Math.pow(10, Math.floor(Math.log10(n)));
  const scaled = n / pow;
  if (scaled <= 1) return pow;
  if (scaled <= 2) return 2 * pow;
  if (scaled <= 5) return 5 * pow;
  return 10 * pow;
}

function renderBreakdownTable(containerId, rows, primaryField, headerLabel, fallbackField) {
  const el = $(containerId);
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = `<div class="empty-state" style="padding:18px 8px">Belum ada data.</div>`;
    return;
  }
  el.innerHTML = `
    <table class="data-table" style="min-width:260px">
      <thead>
        <tr>
          <th>${esc(headerLabel)}</th>
          <th class="num">Req</th>
          <th class="num">Tok</th>
          <th class="num">Err</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r) => `
          <tr>
            <td class="mono" style="font-size:11.5px;font-weight:600;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r[primaryField] || r[fallbackField] || "-")}">${esc(r[primaryField] || r[fallbackField] || "-")}</td>
            <td class="num">${fmtNum(r.requests || 0)}</td>
            <td class="num">${fmtCompact(r.totalTokens || 0)}</td>
            <td class="num" style="color:${Number(r.errors || 0) > 0 ? "var(--md-err-text)" : "var(--md-subtext)"}">${fmtNum(r.errors || 0)}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;
}

function populateLogFilterDropdowns(statsData) {
  const fillSelect = (id, defaultLabel, items) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    const seen = new Set();
    const opts = [`<option value="">${esc(defaultLabel)}</option>`];
    items.forEach(({ value, label }) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      opts.push(`<option value="${esc(value)}">${esc(label)}</option>`);
    });
    sel.innerHTML = opts.join("");
    if (seen.has(prev)) sel.value = prev;
  };

  const models = [
    ...(statsData.byModel || []).map((m) => ({ value: m.model, label: m.model })),
    ...state.models.map((m) => ({ value: m.id, label: m.id }))
  ];
  const accts = [
    ...(statsData.byAccount || []).map((a) => ({ value: a.accountId, label: a.label || a.accountId })),
    ...state.accounts.map((a) => ({ value: a.id, label: a.label || a.id }))
  ];
  const keys = [
    ...(statsData.byKey || []).map((k) => ({ value: k.keyId, label: k.name || k.prefix || k.keyId })),
    ...state.keys.map((k) => ({ value: k.id, label: k.name || k.prefix || k.id }))
  ];
  fillSelect("log-filter-model", "Semua Model", models);
  fillSelect("log-filter-account", "Semua Akun", accts);
  fillSelect("log-filter-key", "Semua Key", keys);
}

async function loadLogs() {
  const params = new URLSearchParams({ limit: "100" });
  const model = $("log-filter-model")?.value || "";
  const accountId = $("log-filter-account")?.value || "";
  const keyId = $("log-filter-key")?.value || "";
  const status = $("log-filter-status")?.value || "";
  if (model) params.set("model", model);
  if (accountId) params.set("accountId", accountId);
  if (keyId) params.set("keyId", keyId);
  if (status) params.set("status", status);

  try {
    const d = await apiFetch(`/api/logs?${params.toString()}`);
    state.logs = d.logs || [];
    renderLogs();
  } catch (err) {
    toast(`Gagal memuat log: ${err.message}`, true);
  }
}

function renderLogs() {
  const wrap = $("st-logs-wrap");
  const q = ($("log-filter-search")?.value || "").trim().toLowerCase();
  const rows = q
    ? state.logs.filter((ev) => {
        const hay = `${ev.model || ""} ${ev.keyName || ""} ${ev.accountLabel || ""} ${ev.accountId || ""} ${ev.error || ""} ${ev.status || ""}`.toLowerCase();
        return hay.includes(q);
      })
    : state.logs;

  $("st-log-count").textContent = `Menampilkan ${rows.length} log`;
  if (!rows.length) {
    wrap.innerHTML = `<div class="empty-state">Tidak ada log yang cocok.</div>`;
    return;
  }

  wrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Waktu</th>
          <th>API Key</th>
          <th>Model</th>
          <th>Akun</th>
          <th class="num">Latency</th>
          <th class="num">Token</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((ev) => {
          const ok = ev.ok !== false && Number(ev.status || 200) < 400;
          const failoverBadge = ev.failover
            ? ` <span class="badge badge-warn" style="font-size:10px;padding:1px 6px">Failover${ev.attempts > 1 ? ` x${ev.attempts}` : ""}</span>`
            : "";
          return `
            <tr>
              <td class="mono" style="font-size:11.5px;white-space:nowrap;color:var(--md-subtext)">${esc(fmtDateTime(ev.ts))}</td>
              <td>${esc(ev.keyName || ev.keyId || "-")}</td>
              <td class="mono" style="font-size:11.5px;font-weight:600">${esc(ev.model || "-")}</td>
              <td>${esc(ev.accountLabel || ev.accountId || "-")}${failoverBadge}</td>
              <td class="num">${fmtMs(ev.latencyMs || 0)}</td>
              <td class="num" title="In: ${fmtNum(ev.inputTokens || 0)} / Out: ${fmtNum(ev.outputTokens || 0)}">${fmtNum(ev.totalTokens || 0)}</td>
              <td>
                <span class="badge ${ok ? "badge-ok" : "badge-err"}" title="${esc(ev.error || "")}">${esc(ev.status || (ok ? 200 : 500))}</span>
                ${ev.error ? `<div class="text-err truncate" style="max-width:200px;font-size:11px;margin-top:2px" title="${esc(ev.error)}">${esc(ev.error)}</div>` : ""}
              </td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

async function resetStats() {
  const ok = await confirmDialog({
    title: "Reset Semua Statistik?",
    message: "Ringkasan pemakaian, grafik, dan log request akan dikosongkan. API keys dan akun tetap aman.",
    okLabel: "Reset Statistik",
    danger: true
  });
  if (!ok) return;
  try {
    await apiFetch("/api/stats/reset", { method: "POST", body: {} });
    toast("Statistik dan log direset");
    await Promise.all([loadStats(), loadLogs()]);
  } catch (err) {
    toast(`Gagal reset statistik: ${err.message}`, true);
  }
}

/* ---------- TAB 4: API Keys & Snippets ---------- */
async function loadModels() {
  const d = await apiFetch("/api/models");
  state.models = d.models || [];
  return state.models;
}

async function loadKeys() {
  try {
    const d = await apiFetch("/api/keys");
    state.keys = d.keys || [];
    renderKeys();
    loadTunnelStatus();
  } catch (err) {
    toast(`Gagal memuat API keys: ${err.message}`, true);
  }
}

function renderKeys() {
  if ($("ep-openai-url")) $("ep-openai-url").textContent = getOpenAiBaseUrl();
  if ($("ep-anthropic-url")) $("ep-anthropic-url").textContent = getAnthropicEndpoint();
  $("r4x-base-url-inline").textContent = getOpenAiBaseUrl();
  $("keys-count-sub").textContent = `${state.keys.length} key tersimpan`;

  const wrap = $("keys-table-wrap");
  if (!state.keys.length) {
    wrap.innerHTML = `<div class="empty-state">${icon("key", "ico-lg")}<span>Belum ada API key. Klik Buat API Key untuk menghubungkan client.</span></div>`;
    return;
  }

  wrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Nama</th>
          <th>Prefix</th>
          <th>Batas</th>
          <th class="num">Pemakaian</th>
          <th>Terakhir Dipakai</th>
          <th>Aktif</th>
          <th class="num">Aksi</th>
        </tr>
      </thead>
      <tbody>
        ${state.keys.map((k) => {
          const u = k.usage || {};
          const rpmText = Number(k.rpmLimit) > 0 ? `${k.rpmLimit} rpm` : "Bebas";
          const dailyText = Number(k.dailyTokenLimit) > 0 ? `${fmtCompact(k.dailyTokenLimit)}/hari` : "Bebas";
          const scopeModel = Array.isArray(k.allowedModels) && k.allowedModels.length ? `${k.allowedModels.length} model` : "Semua model";
          const scopeAcct = Array.isArray(k.allowedAccountIds) && k.allowedAccountIds.length ? `${k.allowedAccountIds.length} akun` : "Semua akun";
          return `
            <tr>
              <td>
                <div style="font-weight:600">${esc(k.name || "Key")}</div>
                <div class="text-sub" style="font-size:11px">${esc(scopeModel)} · ${esc(scopeAcct)}</div>
              </td>
              <td class="mono" style="font-size:12px">${esc(k.prefix || "agyr-")}…${esc(k.last4 || "****")}</td>
              <td style="font-size:11.5px;color:var(--md-subtext)">
                <div class="mono">${esc(rpmText)}</div>
                <div class="mono">${esc(dailyText)}</div>
              </td>
              <td class="num">
                <div>${fmtNum(u.requests || 0)} req</div>
                <div class="text-sub" style="font-size:11px">${fmtCompact(u.totalTokens || 0)} tok</div>
              </td>
              <td class="mono" style="font-size:11.5px;color:var(--md-subtext);white-space:nowrap">${esc(k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : "-")}</td>
              <td>
                <button type="button" class="switch ${k.enabled !== false ? "on" : ""}" role="switch" aria-checked="${k.enabled !== false}" aria-label="Toggle API key" data-action="toggle-key" data-key-id="${esc(k.id)}" data-enabled="${k.enabled !== false ? "1" : "0"}"></button>
              </td>
              <td class="num">
                <button type="button" class="btn btn-err btn-xs" data-action="delete-key" data-key-id="${esc(k.id)}" data-key-name="${esc(k.name || k.prefix || "Key")}">
                  ${icon("trash", "ico-sm")}
                  <span>Hapus</span>
                </button>
              </td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

async function openCreateKeyModal() {
  $("form-create-key").reset();
  $("ck-rpm").value = "60";
  $("ck-daily").value = "0";
  openModal("modal-create-key");
  await ensureMetaLists();

  const modelsBox = $("ck-models-list");
  if (!state.models.length) {
    modelsBox.innerHTML = `<span class="text-sub">Tidak ada daftar model (biarkan kosong untuk semua model).</span>`;
  } else {
    modelsBox.innerHTML = state.models.map((m) => `
      <label class="check-pill">
        <input type="checkbox" name="allowedModels" value="${esc(m.id)}" />
        <span class="mono">${esc(m.id)}</span>
      </label>`).join("");
  }

  const acctsBox = $("ck-accounts-list");
  if (!state.accounts.length) {
    acctsBox.innerHTML = `<span class="text-sub">Biarkan kosong untuk mengizinkan semua akun.</span>`;
  } else {
    acctsBox.innerHTML = state.accounts.map((a) => `
      <label class="check-pill">
        <input type="checkbox" name="allowedAccountIds" value="${esc(a.id)}" />
        <span>${esc(a.label || a.id)}</span>
      </label>`).join("");
  }
}

async function handleCreateKeySubmit(e) {
  e.preventDefault();
  const btn = $("btn-submit-create-key");
  const name = $("ck-name").value.trim();
  if (!name) return;
  const rpmLimit = Math.max(0, Number($("ck-rpm").value || 0));
  const dailyTokenLimit = Math.max(0, Number($("ck-daily").value || 0));
  const allowedModels = Array.from(document.querySelectorAll('#ck-models-list input[name="allowedModels"]:checked')).map((i) => i.value);
  const allowedAccountIds = Array.from(document.querySelectorAll('#ck-accounts-list input[name="allowedAccountIds"]:checked')).map((i) => i.value);

  btn.disabled = true;
  try {
    const res = await apiFetch("/api/keys", {
      method: "POST",
      body: { name, rpmLimit, dailyTokenLimit, allowedModels, allowedAccountIds, enabled: true }
    });
    closeModal("modal-create-key");
    $("mrk-name").textContent = `Key: ${res.key?.name || name}`;
    $("mrk-secret").textContent = res.secret || "";
    openModal("modal-reveal-key");
    await loadKeys();
  } catch (err) {
    toast(`Gagal membuat key: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function toggleKey(keyId, currentlyEnabled) {
  try {
    await apiFetch(`/api/keys/${encodeURIComponent(keyId)}`, {
      method: "PATCH",
      body: { enabled: !currentlyEnabled }
    });
    toast(!currentlyEnabled ? "API key diaktifkan" : "API key dinonaktifkan");
    await loadKeys();
  } catch (err) {
    toast(`Gagal mengubah status key: ${err.message}`, true);
  }
}

async function deleteKey(keyId, name) {
  const ok = await confirmDialog({
    title: "Hapus API Key?",
    message: `Client yang memakai "${name}" akan langsung ditolak dengan HTTP 401.`,
    okLabel: "Hapus Key",
    danger: true
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" });
    toast("API key dihapus");
    await loadKeys();
  } catch (err) {
    toast(`Gagal menghapus key: ${err.message}`, true);
  }
}

async function loadSnippets() {
  try {
    const base = encodeURIComponent(getEffectiveBaseUrl());
    const d = await apiFetch(`/api/snippets?baseUrl=${base}`);
    state.snippets = d;
    $("ep-openai-url").textContent = getOpenAiBaseUrl();
    $("ep-anthropic-url").textContent = getAnthropicEndpoint();
    $("r4x-base-url-inline").textContent = getOpenAiBaseUrl();
    renderSnippet();
  } catch (_) {
    renderSnippet();
  }
}

function buildFallbackSnippets() {
  const base = getOpenAiBaseUrl();
  const anth = getAnthropicEndpoint();
  const model = state.snippets?.defaultModel || state.settings?.defaultModel || state.models[0]?.id || "gemini-2.5-flash";
  return {
    curlOpenai: `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer AGY_ROUTER_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${model}",\n    "messages": [{"role": "user", "content": "Halo dari AGY Router"}]\n  }'`,
    curlAnthropic: `curl ${anth} \\\n  -H "x-api-key: AGY_ROUTER_API_KEY" \\\n  -H "anthropic-version: 2023-06-01" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${model}",\n    "max_tokens": 512,\n    "messages": [{"role": "user", "content": "Halo Anthropic API"}]\n  }'`,
    pythonOpenai: `from openai import OpenAI\n\nclient = OpenAI(\n    base_url="${base}",\n    api_key="AGY_ROUTER_API_KEY",\n)\n\nresp = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Halo!"}],\n)\nprint(resp.choices[0].message.content)`,
    customClient: `Provider Type : OpenAI Compatible\nBase URL      : ${base}\nAPI Key       : AGY_ROUTER_API_KEY\nModels List   : ${base}/models\nDefault Model : ${model}`,
    r4xassist: `Nama Provider : AGY Router\nBase URL      : ${base}\nAPI Key       : AGY_ROUTER_API_KEY\nModel         : ${model} (atau tekan Ambil Model otomatis)`
  };
}

function renderSnippet() {
  const tab = state.snippetTab || "curlOpenai";
  document.querySelectorAll("[data-snippet]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-snippet") === tab);
  });
  const serverSnips = state.snippets?.snippets || {};
  const fallback = buildFallbackSnippets();
  const code = serverSnips[tab] || fallback[tab] || "";
  $("snippet-title").textContent = SNIPPET_LABELS[tab] || tab;
  $("snippet-code").textContent = code;
  $("snippet-r4x-note").classList.toggle("hidden", tab !== "r4xassist");
}

/* ---------- TAB 5: Accounts & Routing ---------- */
async function loadAccounts() {
  try {
    const d = await apiFetch("/api/accounts");
    state.accounts = d.accounts || [];
    renderAccounts();
    const nbA = $("nav-acct-badge");
    if (nbA) {
      nbA.textContent = String(state.accounts.length);
      nbA.classList.remove("hidden");
    }
  } catch (err) {
    toast(`Gagal memuat akun: ${err.message}`, true);
  }
}

function renderAccounts() {
  const list = $("accounts-list");
  if (!state.accounts.length) {
    list.innerHTML = `<div class="empty-state">Belum ada profil akun.</div>`;
    return;
  }
  const loggedInCount = state.accounts.filter((a) => a.enabled !== false && a.loggedIn !== false).length;
  if ($("accounts-count-sub")) $("accounts-count-sub").textContent = `${state.accounts.length} profil (${loggedInCount} aktif) · mode 1 akun aktif.`;
  const idleBadge = $("strategy-idle-badge");
  if (idleBadge) idleBadge.classList.toggle("hidden", loggedInCount > 1);

  const quotaById = new Map();
  for (const qa of (state.quotas?.accounts || [])) {
    if (qa?.id) quotaById.set(qa.id, qa);
  }

  list.innerHTML = state.accounts.map((a) => {
    const isDef = Boolean(a.isDefault || a.id === "default");
    const enabled = a.enabled !== false;
    const cooling = a.coolingDownUntil && new Date(a.coolingDownUntil).getTime() > Date.now();
    const qa = quotaById.get(a.id);
    const qBuckets = Array.isArray(qa?.buckets) ? qa.buckets : [];
    const avgPct = qa?.summary?.avgPercent ?? a.quotaSummary?.avgPercent;

    const badges = [
      !enabled ? `<span class="badge badge-neutral">Off</span>` : cooling ? `<span class="badge badge-warn">Cooldown</span>` : a.loggedIn === false ? `<span class="badge badge-err">Login</span>` : `<span class="badge badge-ok">Aktif</span>`
    ];
    const planBadge = renderPlanBadge(a.tier || a.plan, a.tierSource);
    if (planBadge) badges.push(planBadge);
    if (Number.isFinite(Number(avgPct))) {
      badges.push(`<span class="badge badge-neutral mono">${fmtPct(avgPct)}</span>`);
    }

    const quotaHtml = qBuckets.length
      ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:6px">${qBuckets.map((b) => {
          const pct = Math.max(0, Math.min(100, Number(b.remainingPercent ?? b.percent ?? 0)));
          const cls = healthClass(pct);
          const lbl = esc(b.label || b.name || b.id || "Kuota");
          const rst = b.resetAt ? fmtCountdown(b.resetAt) : (b.resetInSec ? fmtCountdown(new Date(Date.now() + b.resetInSec * 1000).toISOString()) : "");
          return `<div style="display:flex;align-items:center;gap:8px;font-size:11.5px">
            <span class="truncate" style="width:110px;color:var(--md-subtext)">${lbl}</span>
            <div class="progress-track" style="flex:1;height:6px"><div class="progress-fill ${cls}" style="width:${pct}%"></div></div>
            <span class="mono" style="min-width:36px;text-align:right">${fmtPct(pct)}</span>
            ${rst ? `<span class="mono" style="color:var(--md-subtext);font-size:10.5px">${rst}</span>` : ""}
          </div>`;
        }).join("")}</div>`
      : "";

    return `
      <div class="account-item">
        <div class="account-item-info">
          <div class="account-item-title">
            <span>${esc(a.label || a.id)}</span>
            ${badges.join("")}
          </div>
          <div class="account-item-meta">
            ${a.email ? `${esc(a.email)} · ` : ""}<span class="mono">${fmtNum(a.totalRequests || 0)} req</span>
          </div>
          ${quotaHtml}
          ${cooling ? `<div class="text-sub" style="color:var(--md-on-warn-cont)">Cooldown s/d ${esc(fmtDateTime(a.coolingDownUntil))}</div>` : ""}
          ${a.lastError && !cooling ? `<div class="text-err" style="max-width:560px;white-space:pre-wrap;word-break:break-word">${escWithLinks(a.lastError)}</div>` : ""}
        </div>

        <div class="account-item-actions">
          <button type="button" class="btn btn-tonal btn-xs" data-action="refresh-quota" data-account-id="${esc(a.id)}" title="Cek kuota">
            ${icon("refresh", "ico-sm")}
            <span>Kuota</span>
          </button>
          <button type="button" class="btn btn-tonal btn-xs" data-action="test-account" data-account-id="${esc(a.id)}">
            ${icon("play", "ico-sm")}
            <span>Test</span>
          </button>
          ${!isDef ? `
            <button type="button" class="btn ${a.loggedIn === false ? "btn-pri" : "btn-tonal"} btn-xs" data-action="start-account-login" data-account-id="${esc(a.id)}">
              ${icon("key", "ico-sm")}
              <span>${a.loggedIn === false ? "Login" : "Re-login"}</span>
            </button>` : ""}
          <button type="button" class="btn btn-tonal btn-xs" data-action="edit-account" data-account-id="${esc(a.id)}">
            ${icon("edit", "ico-sm")}
          </button>
          <button type="button" class="switch ${enabled ? "on" : ""}" role="switch" aria-checked="${enabled}" aria-label="Toggle akun" data-action="toggle-account" data-account-id="${esc(a.id)}" data-enabled="${enabled ? "1" : "0"}"></button>
          ${!isDef ? `
            <button type="button" class="btn btn-err btn-xs" data-action="delete-account" data-account-id="${esc(a.id)}" data-account-label="${esc(a.label || a.id)}">
              ${icon("trash", "ico-sm")}
            </button>` : ""}
        </div>
      </div>`;
  }).join("");
}

async function handleAddAccountSubmit(e) {
  e.preventDefault();
  const btn = $("btn-submit-add-account");
  const label = $("aa-label").value.trim();
  if (!label) return;
  const priorityRaw = $("aa-priority").value;
  const priority = priorityRaw === "" ? 50 : Math.max(0, Math.min(1000, Number(priorityRaw)));
  const weight = Number($("aa-weight").value || 1);
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/accounts", {
      method: "POST",
      body: { label, priority, weight, enabled: false }
    });
    closeModal("modal-add-account");
    $("form-add-account").reset();
    await loadAccounts();
    const newId = res.account?.id;
    if (newId) {
      await startAccountLogin(newId, res.account?.label || label, res.loginCommand || res.account?.loginCommand || "");
    }
  } catch (err) {
    toast(`Gagal menambah akun: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function startAccountLogin(accountId, labelOverride = "", cmdOverride = "") {
  const acct = state.accounts.find((x) => x.id === accountId);
  const label = labelOverride || acct?.label || accountId;
  const cmd = cmdOverride || acct?.loginCommand || `HOME=${acct?.profileDir || ""} agy login`;

  $("mlc-account-id").value = accountId;
  $("mlc-label").textContent = label;
  $("mlc-cmd").textContent = cmd;
  $("mlc-code-input").value = "";
  $("mlc-loading").classList.remove("hidden");
  $("mlc-error").classList.add("hidden");
  $("mlc-oauth-box").classList.add("hidden");
  $("mlc-submit-btn").disabled = true;
  state.pendingOAuthUrl = "";
  openModal("modal-login-cmd");

  try {
    const res = await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}/login/start`, {
      method: "POST",
      body: {}
    });
    if ($("mlc-account-id").value !== accountId) return;
    state.pendingOAuthUrl = res.url || "";
    $("mlc-open-link").href = state.pendingOAuthUrl || "#";
    $("mlc-loading").classList.add("hidden");
    $("mlc-oauth-box").classList.remove("hidden");
    $("mlc-submit-btn").disabled = false;
  } catch (err) {
    if ($("mlc-account-id").value !== accountId) return;
    $("mlc-loading").classList.add("hidden");
    $("mlc-error").textContent = err.message || "Gagal membuat link login.";
    $("mlc-error").classList.remove("hidden");
  }
}

async function handleCompleteLoginSubmit(e) {
  e.preventDefault();
  const accountId = $("mlc-account-id").value;
  const code = $("mlc-code-input").value.trim();
  if (!accountId || !code) return;
  const btn = $("mlc-submit-btn");
  const errEl = $("mlc-error");
  errEl.classList.add("hidden");
  btn.disabled = true;
  try {
    const res = await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}/login/complete`, {
      method: "POST",
      body: { code }
    });
    $("mlc-account-id").value = "";
    closeModal("modal-login-cmd");
    toast(res.message || "Login berhasil.");
    await loadAccounts();
    apiFetch("/api/quotas/refresh", { method: "POST", body: { accountId } }).catch(() => {});
  } catch (err) {
    errEl.textContent = err.message || "Verifikasi gagal.";
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

async function testAccount(accountId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}/test`, { method: "POST", body: {} });
    if (res.ok) {
      toast(`Akun OK (${fmtMs(res.latencyMs || 0)}${res.modelsCount ? `, ${res.modelsCount} model` : ""})`);
    } else {
      toast(res.error || res.message || "Tes akun gagal", true);
    }
    await loadAccounts();
  } catch (err) {
    toast(`Tes akun gagal: ${err.message}`, true);
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function toggleAccount(accountId, currentlyEnabled) {
  const turningOn = !currentlyEnabled;
  const target = state.accounts.find((x) => x.id === accountId);
  try {
    const res = await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { enabled: turningOn }
    });
    if (Array.isArray(res.accounts)) {
      state.accounts = res.accounts;
      renderAccounts();
    } else {
      await loadAccounts();
    }
    const disabledCount = Array.isArray(res.disabledIds) ? res.disabledIds.length : 0;
    const lbl = target?.label || accountId;
    if (turningOn) {
      toast(
        disabledCount > 0
          ? `${lbl} aktif (${disabledCount} akun lain otomatis dimatikan)`
          : `${lbl} diaktifkan`
      );
    } else {
      toast(`${lbl} dinonaktifkan`);
    }
  } catch (err) {
    toast(`Gagal mengubah akun: ${err.message}`, true);
  }
}

function openEditAccountModal(accountId) {
  const a = state.accounts.find((x) => x.id === accountId);
  if (!a) return;
  $("ea-id").value = a.id;
  $("ea-label").value = a.label || a.id;
  $("ea-priority").value = a.priority ?? 50;
  $("ea-weight").value = a.weight ?? 1;
  if ($("ea-tier")) $("ea-tier").value = a.tierSource === "manual" ? (a.tier || "") : "";
  if ($("ea-tier")) $("ea-tier").placeholder = a.tier && a.tierSource !== "manual" ? `Otomatis: ${a.tier}` : "Otomatis (mis. Google AI Pro · Trial)";
  openModal("modal-edit-account");
}

async function handleEditAccountSubmit(e) {
  e.preventDefault();
  const id = $("ea-id").value;
  const label = $("ea-label").value.trim();
  const priorityRaw = $("ea-priority").value;
  const priority = priorityRaw === "" ? 50 : Math.max(0, Math.min(1000, Number(priorityRaw)));
  const weight = Number($("ea-weight").value || 1);
  const tier = $("ea-tier") ? $("ea-tier").value.trim() : undefined;
  try {
    const body = { label, priority, weight };
    if (tier !== undefined) body.tier = tier;
    await apiFetch(`/api/accounts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body
    });
    closeModal("modal-edit-account");
    toast("Akun diperbarui");
    await loadAccounts();
  } catch (err) {
    toast(`Gagal menyimpan akun: ${err.message}`, true);
  }
}

async function deleteAccount(accountId, label) {
  const ok = await confirmDialog({
    title: "Hapus Profil Akun?",
    message: `Profil "${label}" akan dihapus dari daftar routing AGY Router.`,
    okLabel: "Hapus Akun",
    danger: true
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" });
    toast("Akun dihapus");
    await loadAccounts();
  } catch (err) {
    toast(`Gagal menghapus akun: ${err.message}`, true);
  }
}

async function loadSettings() {
  try {
    const d = await apiFetch("/api/settings");
    state.settings = d.settings || {};
    renderSettings(state.settings);
  } catch (err) {
    toast(`Gagal memuat pengaturan: ${err.message}`, true);
  }
}

function renderSettings(s) {
  const strat = s.routingStrategy || "highest-quota";
  document.querySelectorAll("[data-strategy]").forEach((card) => {
    card.classList.toggle("selected", card.getAttribute("data-strategy") === strat);
  });
  $("set-quota-threshold").value = s.quotaThresholdPct ?? 5;
  $("set-cooldown").value = s.cooldownSeconds ?? 120;
  $("set-timeout").value = Math.round((Number(s.requestTimeoutMs || 120000)) / 1000);
  $("set-max-concurrent").value = s.maxConcurrentPerAccount ?? 2;
  $("set-max-failover").value = s.maxFailoverAttempts ?? 2;
  $("set-default-model").value = s.defaultModel || "";
  $("set-public-url").value = s.publicBaseUrl || "";
}

async function selectStrategy(strategy) {
  try {
    const res = await apiFetch("/api/settings", {
      method: "PATCH",
      body: { routingStrategy: strategy }
    });
    state.settings = res.settings || Object.assign({}, state.settings, { routingStrategy: strategy });
    renderSettings(state.settings);
    toast(`Strategi diubah ke ${strategy}`);
  } catch (err) {
    toast(`Gagal mengganti strategi: ${err.message}`, true);
  }
}

async function handleSaveSettingsSubmit(e) {
  e.preventDefault();
  const btn = $("btn-save-settings");
  btn.disabled = true;
  try {
    const payload = {
      quotaThresholdPct: Math.max(0, Math.min(95, Number($("set-quota-threshold").value || 0))),
      cooldownSeconds: Math.max(5, Number($("set-cooldown").value || 60)),
      requestTimeoutMs: Math.max(10, Number($("set-timeout").value || 120)) * 1000,
      maxConcurrentPerAccount: Math.max(1, Number($("set-max-concurrent").value || 1)),
      maxFailoverAttempts: Math.max(1, Math.min(10, Number($("set-max-failover").value || 1))),
      defaultModel: $("set-default-model").value.trim(),
      publicBaseUrl: $("set-public-url").value.trim()
    };
    const res = await apiFetch("/api/settings", { method: "PATCH", body: payload });
    state.settings = res.settings || Object.assign({}, state.settings, payload);
    renderSettings(state.settings);
    state.snippets = null;
    toast("Pengaturan disimpan");
  } catch (err) {
    toast(`Gagal menyimpan pengaturan: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Auth Actions ---------- */
async function handleLoginSubmit(e) {
  e.preventDefault();
  const errEl = $("login-error");
  const btn = $("login-submit-btn");
  const key = $("login-key-input").value.trim();
  if (!key) return;
  errEl.classList.add("hidden");
  btn.disabled = true;
  try {
    await apiFetch("/api/auth/login", { method: "POST", body: { key } });
    $("login-key-input").value = "";
    await checkAuthAndBoot();
  } catch (err) {
    errEl.textContent = err.message || "Admin key tidak valid";
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

async function handleLogout() {
  try {
    await apiFetch("/api/auth/logout", { method: "POST", body: {} });
  } catch (_) {}
  state.auth.authenticated = false;
  showAuthGate();
}

async function loadTunnelStatus() {
  try {
    const res = await apiFetch("/api/tunnel");
    renderTunnelStatus(res);
  } catch (err) {
    renderTunnelStatus({ running: false, url: "", error: err.message || "Gagal cek status tunnel." });
  }
}

function renderTunnelStatus(st) {
  const badge = $("tunnel-status-badge");
  const wrap = $("tunnel-url-wrap");
  const urlEl = $("tunnel-url-text");
  const errEl = $("tunnel-err-text");
  const startBtn = $("btn-tunnel-start");
  const stopBtn = $("btn-tunnel-stop");
  if (!badge) return;
  const running = Boolean(st && st.running && st.url);
  if (running) {
    badge.textContent = "Aktif";
    badge.className = "badge badge-ok";
    if (wrap) wrap.classList.remove("hidden");
    if (urlEl) urlEl.textContent = st.url;
    if (startBtn) startBtn.classList.add("hidden");
    if (stopBtn) stopBtn.classList.remove("hidden");
  } else {
    badge.textContent = st?.starting ? "Menyiapkan..." : "Mati";
    badge.className = st?.starting ? "badge badge-primary" : "badge badge-neutral";
    if (wrap) wrap.classList.add("hidden");
    if (urlEl) urlEl.textContent = "-";
    if (startBtn) {
      startBtn.classList.remove("hidden");
      startBtn.disabled = false;
      startBtn.innerHTML = `<span>Aktifkan Quick Tunnel</span>`;
    }
    if (stopBtn) stopBtn.classList.add("hidden");
  }
  if (errEl) {
    if (st && st.error) {
      errEl.textContent = st.error;
      errEl.classList.remove("hidden");
    } else {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
  }
}

async function startQuickTunnel() {
  const btn = $("btn-tunnel-start");
  const badge = $("tunnel-status-badge");
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span>Menyiapkan URL...</span>`;
  }
  if (badge) {
    badge.textContent = "Menyiapkan...";
    badge.className = "badge badge-primary";
  }
  try {
    const res = await apiFetch("/api/tunnel/start", { method: "POST" });
    renderTunnelStatus(res);
    if (res?.url) {
      toast("Quick Tunnel aktif!");
    } else {
      toast(res?.error || "Gagal mengaktifkan Quick Tunnel.", true);
    }
  } catch (err) {
    renderTunnelStatus({ running: false, error: err.message || "Gagal mengaktifkan Quick Tunnel." });
    toast(err.message || "Gagal mengaktifkan Quick Tunnel.", true);
  }
}

async function stopQuickTunnel() {
  try {
    const res = await apiFetch("/api/tunnel/stop", { method: "POST" });
    renderTunnelStatus(res);
    toast("Quick Tunnel dimatikan.");
  } catch (err) {
    toast(err.message || "Gagal mematikan Quick Tunnel.", true);
  }
}

/* ---------- Event Binding ---------- */
function bindEvents() {
  document.addEventListener("click", (e) => {
    const tabBtn = e.target.closest("[data-tab]");
    if (tabBtn) {
      switchTab(tabBtn.getAttribute("data-tab"));
      return;
    }

    const jumpBtn = e.target.closest("[data-tab-jump]");
    if (jumpBtn) {
      switchTab(jumpBtn.getAttribute("data-tab-jump"));
      return;
    }

    const rangeBtn = e.target.closest("[data-range]");
    if (rangeBtn) {
      const r = rangeBtn.getAttribute("data-range");
      state.statsRange = r;
      document.querySelectorAll("[data-range]").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-range") === r);
      });
      loadStats();
      return;
    }

    const metricBtn = e.target.closest("[data-chart-metric]");
    if (metricBtn) {
      const m = metricBtn.getAttribute("data-chart-metric");
      state.chartMetric = m;
      document.querySelectorAll("[data-chart-metric]").forEach((b) => {
        b.classList.toggle("active-soft", b.getAttribute("data-chart-metric") === m);
      });
      if (state.stats) renderStatsChart(state.stats.series || []);
      return;
    }

    const snipBtn = e.target.closest("[data-snippet]");
    if (snipBtn) {
      state.snippetTab = snipBtn.getAttribute("data-snippet");
      renderSnippet();
      return;
    }

    const stratBtn = e.target.closest("[data-strategy]");
    if (stratBtn) {
      selectStrategy(stratBtn.getAttribute("data-strategy"));
      return;
    }

    const closeBtn = e.target.closest("[data-close-modal]");
    if (closeBtn) {
      closeModal(closeBtn.getAttribute("data-close-modal"));
      return;
    }

    const actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      const act = actionEl.getAttribute("data-action");
      if (act === "toggle-theme") {
        applyTheme(state.theme === "charcoal" ? "light" : "charcoal");
      } else if (act === "refresh-current") {
        loadTabData(state.tab);
      } else if (act === "check-update") {
        checkRouterUpdate();
      } else if (act === "refresh-overview") {
        loadOverview();
      } else if (act === "refresh-all-quotas") {
        loadQuotas(true);
      } else if (act === "refresh-quota") {
        refreshSingleQuota(actionEl.getAttribute("data-account-id"), actionEl);
      } else if (act === "refresh-logs") {
        loadLogs();
      } else if (act === "refresh-keys") {
        loadKeys();
      } else if (act === "start-tunnel") {
        startQuickTunnel();
      } else if (act === "stop-tunnel") {
        stopQuickTunnel();
      } else if (act === "copy-tunnel-v1") {
        const u = ($("tunnel-url-text")?.textContent || "").trim().replace(/\/+$/, "");
        if (u && u !== "-") copyText(`${u}/v1`, "Base URL /v1");
      } else if (act === "refresh-accounts") {
        loadAccounts();
      } else if (act === "confirm-reset-stats") {
        resetStats();
      } else if (act === "open-create-key") {
        openCreateKeyModal();
      } else if (act === "open-add-account") {
        openModal("modal-add-account");
      } else if (act === "open-r4x-snippet") {
        switchTab("keys", { snippetTab: "r4xassist" });
      } else if (act === "copy-text-el") {
        const target = $(actionEl.getAttribute("data-target"));
        const lbl = actionEl.getAttribute("data-copy-label") || "";
        copyText(target ? target.textContent.trim() : "", lbl);
      } else if (act === "toggle-key") {
        toggleKey(actionEl.getAttribute("data-key-id"), actionEl.getAttribute("data-enabled") === "1");
      } else if (act === "delete-key") {
        deleteKey(actionEl.getAttribute("data-key-id"), actionEl.getAttribute("data-key-name"));
      } else if (act === "test-account") {
        testAccount(actionEl.getAttribute("data-account-id"), actionEl);
      } else if (act === "start-account-login") {
        startAccountLogin(actionEl.getAttribute("data-account-id"));
      } else if (act === "copy-oauth-url") {
        copyText(state.pendingOAuthUrl || "", "Link login");
      } else if (act === "edit-account") {
        openEditAccountModal(actionEl.getAttribute("data-account-id"));
      } else if (act === "toggle-account") {
        toggleAccount(actionEl.getAttribute("data-account-id"), actionEl.getAttribute("data-enabled") === "1");
      } else if (act === "delete-account") {
        deleteAccount(actionEl.getAttribute("data-account-id"), actionEl.getAttribute("data-account-label"));
      } else if (act === "logout") {
        handleLogout();
      }
      return;
    }

    if (e.target.classList.contains("modal-backdrop") && e.target.getAttribute("data-no-backdrop-close") !== "1") {
      closeModal(e.target.id);
    }
  });

async function checkRouterUpdate() {
  const sbBtn = $("sb-update-btn");
  if (sbBtn) sbBtn.textContent = "Mengecek...";
  try {
    const res = await apiFetch("/api/update");
    if (!res.ok) {
      toast(res.error || "Gagal mengecek update.", "err");
      if (sbBtn) sbBtn.textContent = "Cek Update";
      return;
    }
    if (!res.hasUpdate) {
      if (sbBtn) {
        sbBtn.textContent = "Terbaru";
        sbBtn.className = "badge badge-ok mono";
      }
      toast(`Sudah versi terbaru (${res.currentCommit || res.currentVersion}).`, "ok");
      return;
    }
    if (sbBtn) {
      sbBtn.textContent = `Update (${res.behind})`;
      sbBtn.className = "badge badge-warn mono";
    }
    const summary = Array.isArray(res.commits) && res.commits.length
      ? `\n\nPerubahan:\n${res.commits.slice(0, 5).join("\n")}`
      : "";
    const proceed = await confirmDialog({
      title: `Update Tersedia (${res.behind} commit)`,
      message: `Commit saat ini: ${res.currentCommit || "-"} → Terbaru: ${res.latestCommit || "-"}${summary}\n\nPull & restart AGY Router sekarang?`,
      okLabel: "Update Sekarang",
      danger: false,
    });
    if (!proceed) return;
    if (sbBtn) sbBtn.textContent = "Updating...";
    const apply = await apiFetch("/api/update", { method: "POST" });
    if (!apply.ok) {
      toast(apply.error || "Update gagal.", "err");
      if (sbBtn) sbBtn.textContent = `Update (${res.behind})`;
      return;
    }
    toast(`Update berhasil (${apply.currentCommit || ""}). Menunggu server aktif kembali...`, "ok");
    if (sbBtn) sbBtn.textContent = "Restarting...";
    const deadline = Date.now() + 25000;
    const waitAlive = async () => {
      await new Promise((r) => setTimeout(r, 1200));
      while (Date.now() < deadline) {
        try {
          const h = await fetch("/health", { cache: "no-store" });
          if (h.ok) {
            window.location.reload();
            return;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 800));
      }
      if (sbBtn) sbBtn.textContent = "Muat Ulang";
      toast("Update selesai. Tekan refresh jika halaman belum termuat.", "warn");
    };
    waitAlive();
  } catch (err) {
    toast(err?.message || "Gagal mengecek update.", "err");
    if (sbBtn) sbBtn.textContent = "Cek Update";
  }
}

  $("mc-ok-btn")?.addEventListener("click", () => {
    const r = state.confirmResolver;
    state.confirmResolver = null;
    closeModal("modal-confirm");
    if (r) r(true);
  });
  $("mc-cancel-btn")?.addEventListener("click", () => closeModal("modal-confirm"));

  $("login-form")?.addEventListener("submit", handleLoginSubmit);
  $("form-create-key")?.addEventListener("submit", handleCreateKeySubmit);
  $("form-add-account")?.addEventListener("submit", handleAddAccountSubmit);
  $("form-complete-login")?.addEventListener("submit", handleCompleteLoginSubmit);
  $("form-edit-account")?.addEventListener("submit", handleEditAccountSubmit);
  $("settings-form")?.addEventListener("submit", handleSaveSettingsSubmit);

  ["log-filter-model", "log-filter-account", "log-filter-key", "log-filter-status"].forEach((id) => {
    $(id)?.addEventListener("change", () => loadLogs());
  });
  $("log-filter-search")?.addEventListener("input", () => {
    clearTimeout(state.logFilterTimer);
    state.logFilterTimer = setTimeout(renderLogs, 120);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => {
      if (m.getAttribute("data-no-backdrop-close") !== "1") closeModal(m.id);
    });
  });
}

/* ---------- Boot ---------- */
initTheme();
bindEvents();
checkAuthAndBoot();
