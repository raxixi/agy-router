import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripNoise } from "./agy-runner.js";

const DEFAULT_ID = "default";
const TOKEN_REL_PATH = path.join(".gemini", "antigravity-cli", "antigravity-oauth-token-unified");

function shellQuote(val) {
  const s = String(val ?? "");
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function readTokenMeta(homeDir) {
  if (!homeDir) return { loggedIn: false, email: "", tier: "", authMethod: "" };
  const tokenPath = path.join(homeDir, TOKEN_REL_PATH);
  try {
    if (!fs.existsSync(tokenPath)) return { loggedIn: false, email: "", tier: "", authMethod: "" };
    const raw = fs.readFileSync(tokenPath, "utf8").trim();
    if (!raw) return { loggedIn: false, email: "", tier: "", authMethod: "" };
    try {
      const parsed = JSON.parse(raw);
      return {
        loggedIn: true,
        email: typeof parsed.id_token_email === "string"
          ? parsed.id_token_email
          : (typeof parsed.email === "string" ? parsed.email : ""),
        tier: typeof parsed.tier_display_name === "string" ? parsed.tier_display_name.trim() : "",
        authMethod: typeof parsed.auth_method === "string" ? parsed.auth_method.trim().toLowerCase() : "",
      };
    } catch {
      return { loggedIn: true, email: "", tier: "", authMethod: "" };
    }
  } catch {
    return { loggedIn: false, email: "", tier: "", authMethod: "" };
  }
}

const TIER_SOURCE_RANK = Object.freeze({
  "": 0,
  inferred: 1,
  auth_method: 2,
  vault: 3,
  token: 4,
  cli: 5,
  manual: 6,
});

function resolveAccountTier(rec, tokenMeta, q) {
  const recTier = typeof rec?.tier === "string" ? rec.tier.trim() : "";
  const recSrc = typeof rec?.tierSource === "string" ? rec.tierSource.trim() : (recTier ? "vault" : "");
  const qTier = typeof q?.tier === "string" && q.tier.trim()
    ? q.tier.trim()
    : (typeof q?.plan === "string" ? q.plan.trim() : "");
  const qSrc = typeof q?.tierSource === "string" ? q.tierSource.trim() : (qTier ? "cli" : "");

  const candidates = [];
  if (recTier) candidates.push({ tier: recTier, source: recSrc || "vault" });
  if (tokenMeta?.tier) candidates.push({ tier: tokenMeta.tier, source: "token" });
  if (qTier) candidates.push({ tier: qTier, source: qSrc || "inferred" });
  if (!candidates.length && tokenMeta?.authMethod && tokenMeta.authMethod !== "consumer") {
    candidates.push({ tier: "Business / Enterprise", source: "auth_method" });
  }
  if (!candidates.length) return { tier: "", source: "" };
  candidates.sort((a, b) => (TIER_SOURCE_RANK[b.source] || 0) - (TIER_SOURCE_RANK[a.source] || 0));
  return candidates[0];
}

function buildLoginCommand(account, agyBin) {
  const bin = shellQuote(agyBin || "/usr/local/bin/agy");
  if (account.isDefault || !account.isolated) {
    return `${bin} login`;
  }
  const dir = account.profileDir || account.homeDir;
  return [
    `HOME=${shellQuote(dir)}`,
    `XDG_CONFIG_HOME=${shellQuote(path.join(dir, ".config"))}`,
    `XDG_DATA_HOME=${shellQuote(path.join(dir, ".local", "share"))}`,
    `XDG_CACHE_HOME=${shellQuote(path.join(dir, ".cache"))}`,
    bin,
    "login",
  ].join(" ");
}

function ensureProfileDirs(profileDir) {
  const subdirs = [
    profileDir,
    path.join(profileDir, ".config"),
    path.join(profileDir, ".local", "share"),
    path.join(profileDir, ".cache"),
  ];
  for (const dir of subdirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
}

function normalizeInt(val, fallback, min, max) {
  const n = Number.parseInt(String(val ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function createAccountManager(config, store, opts = {}) {
  const singleActive = opts.singleActive !== undefined
    ? Boolean(opts.singleActive)
    : config.singleActiveAccount !== false;
  const runtime = new Map(); // id -> { activeRequests, coolingDownUntil, cooldownReason, lastError }
  const pendingLogins = new Map(); // id -> { child, output, url, closed, timer }

  function enforceSingleActive(list, preferredId = null) {
    if (!singleActive || !Array.isArray(list) || !list.length) return [];
    const disabledIds = [];
    if (preferredId) {
      for (const a of list) {
        if (!a) continue;
        if (a.id !== preferredId && a.enabled !== false) {
          a.enabled = false;
          disabledIds.push(a.id);
        } else if (a.id === preferredId) {
          a.enabled = true;
        }
      }
      return disabledIds;
    }
    let kept = null;
    for (const a of list) {
      if (!a || a.enabled === false) continue;
      if (!kept) {
        kept = a.id;
      } else {
        a.enabled = false;
        disabledIds.push(a.id);
      }
    }
    return disabledIds;
  }

  function clearPendingLogin(id) {
    const s = pendingLogins.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    pendingLogins.delete(id);
    try {
      if (s.child && !s.closed && !s.child.killed) s.child.kill("SIGKILL");
    } catch {}
  }

  function getRuntime(id) {
    if (!runtime.has(id)) {
      runtime.set(id, {
        activeRequests: 0,
        coolingDownUntil: 0,
        cooldownReason: "",
        lastError: "",
      });
    }
    return runtime.get(id);
  }

  function loadRaw() {
    const db = store.readAccounts({ accounts: [] });
    const list = Array.isArray(db.accounts) ? [...db.accounts] : [];
    let changed = false;
    let defIdx = list.findIndex((a) => a && a.id === DEFAULT_ID);
    if (defIdx < 0) {
      list.unshift({
        id: DEFAULT_ID,
        label: "Default (System)",
        isDefault: true,
        isolated: false,
        homeDir: config.defaultHome,
        profileDir: config.defaultHome,
        enabled: true,
        priority: 100,
        weight: 10,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        totalRequests: 0,
        lastError: "",
      });
      changed = true;
    } else {
      const def = list[defIdx];
      if (!def.isDefault || def.isolated || def.homeDir !== config.defaultHome) {
        list[defIdx] = {
          ...def,
          id: DEFAULT_ID,
          isDefault: true,
          isolated: false,
          homeDir: config.defaultHome,
          profileDir: config.defaultHome,
        };
        changed = true;
      }
    }
    if (singleActive && enforceSingleActive(list).length > 0) {
      changed = true;
    }
    if (changed) {
      store.writeAccounts({ accounts: list });
    }
    return list;
  }

  function saveRaw(list) {
    store.writeAccounts({ accounts: list });
  }

  function formatAccount(rec, quotaLookup = null) {
    const rt = getRuntime(rec.id);
    const homeDir = rec.isDefault ? config.defaultHome : rec.profileDir;
    const tokenMeta = readTokenMeta(homeDir);
    const now = Date.now();
    const cooling = rt.coolingDownUntil > now;
    if (!cooling && rt.coolingDownUntil > 0) {
      rt.coolingDownUntil = 0;
      rt.cooldownReason = "";
    }

    const q = typeof quotaLookup === "function" ? quotaLookup(rec.id) : null;
    const resolvedTier = resolveAccountTier(rec, tokenMeta, q);
    const quotaSummary = q
      ? {
          ok: q.ok === true,
          avgPercent: typeof q.avgPercent === "number" ? q.avgPercent : null,
          minPercent: typeof q.minPercent === "number" ? q.minPercent : null,
          updatedAt: q.updatedAt || null,
          tier: resolvedTier.tier || q.tier || q.plan || "",
          tierSource: resolvedTier.source || q.tierSource || "",
          error: q.ok ? "" : (q.error || ""),
        }
      : null;

    let status = "active";
    if (rec.enabled === false) status = "disabled";
    else if (!tokenMeta.loggedIn) status = "unauthenticated";
    else if (cooling) status = "cooling_down";
    else if (rt.lastError && !rec.lastUsedAt) status = "error";

    return {
      id: rec.id,
      label: rec.label || rec.id,
      isDefault: rec.isDefault === true,
      isolated: rec.isolated !== false && rec.isDefault !== true,
      enabled: rec.enabled !== false,
      priority: normalizeInt(rec.priority, rec.isDefault ? 100 : 50, 0, 1000),
      weight: normalizeInt(rec.weight, 10, 1, 100),
      status,
      loggedIn: tokenMeta.loggedIn,
      email: tokenMeta.email || rec.email || "",
      authMethod: tokenMeta.authMethod || rec.authMethod || "",
      tier: resolvedTier.tier,
      plan: resolvedTier.tier,
      tierSource: resolvedTier.source,
      profileDir: homeDir,
      loginCommand: buildLoginCommand({ ...rec, profileDir: homeDir }, config.agyBin),
      coolingDownUntil: cooling ? new Date(rt.coolingDownUntil).toISOString() : null,
      cooldownReason: cooling ? rt.cooldownReason : "",
      lastError: rt.lastError || rec.lastError || "",
      lastUsedAt: rec.lastUsedAt || null,
      activeRequests: Math.max(0, rt.activeRequests),
      totalRequests: Math.max(0, Number(rec.totalRequests || 0)),
      quotaSummary,
    };
  }

  function listAccounts(quotaLookup = null) {
    return loadRaw().map((rec) => formatAccount(rec, quotaLookup));
  }

  function getAccount(id, quotaLookup = null) {
    const rec = loadRaw().find((a) => a.id === id);
    return rec ? formatAccount(rec, quotaLookup) : null;
  }

  function getAccountEnv(id) {
    const rec = loadRaw().find((a) => a.id === id);
    if (!rec) return null;
    if (rec.isDefault || !rec.isolated) {
      return { homeDir: config.defaultHome, isolated: false };
    }
    ensureProfileDirs(rec.profileDir);
    return { homeDir: rec.profileDir, isolated: true };
  }

  function createAccount(input = {}) {
    const label = String(input.label || "").trim().slice(0, 64) || "AGY Account";
    const id = `acc-${crypto.randomBytes(4).toString("hex")}`;
    const profilesRoot = path.resolve(config.profilesDir);
    fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
    const profileDir = path.join(profilesRoot, id);
    ensureProfileDirs(profileDir);

    const rec = {
      id,
      label,
      isDefault: false,
      isolated: true,
      homeDir: profileDir,
      profileDir,
      enabled: input.enabled !== false,
      priority: normalizeInt(input.priority, 50, 0, 1000),
      weight: normalizeInt(input.weight, 10, 1, 100),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      totalRequests: 0,
      lastError: "",
    };

    const list = loadRaw();
    let disabledIds = [];
    if (singleActive && rec.enabled) {
      disabledIds = enforceSingleActive(list, rec.id);
    }
    list.push(rec);
    saveRaw(list);
    const formatted = formatAccount(rec);
    return {
      account: formatted,
      loginCommand: formatted.loginCommand,
      disabledIds,
    };
  }

  function updateAccount(id, patch = {}) {
    const list = loadRaw();
    const rec = list.find((a) => a.id === id);
    if (!rec) return null;
    if (patch.label !== undefined) {
      const l = String(patch.label || "").trim().slice(0, 64);
      if (l) rec.label = l;
    }
    let disabledIds = [];
    if (typeof patch.enabled === "boolean") {
      rec.enabled = patch.enabled;
      if (patch.enabled === true && singleActive) {
        disabledIds = enforceSingleActive(list, rec.id);
      }
    }
    if (patch.priority !== undefined) rec.priority = normalizeInt(patch.priority, rec.priority ?? 50, 0, 1000);
    if (patch.weight !== undefined) rec.weight = normalizeInt(patch.weight, rec.weight ?? 10, 1, 100);
    if (patch.tier !== undefined) {
      const cleanTier = String(patch.tier || "").trim().slice(0, 64);
      if (cleanTier) {
        rec.tier = cleanTier;
        rec.tierSource = "manual";
      } else {
        delete rec.tier;
        delete rec.tierSource;
      }
    }
    if (patch.clearCooldown === true) clearCooldown(id);
    saveRaw(list);
    const formatted = formatAccount(rec);
    if (disabledIds.length > 0) {
      formatted.disabledIds = disabledIds;
    }
    return formatted;
  }

  function setAccountTier(id, tier, source = "inferred") {
    const cleanTier = String(tier || "").trim().slice(0, 64);
    const cleanSrc = String(source || "inferred").trim();
    if (!cleanTier) return false;
    const list = loadRaw();
    const rec = list.find((a) => a.id === id);
    if (!rec) return false;
    const curSrc = typeof rec.tierSource === "string" ? rec.tierSource : (rec.tier ? "vault" : "");
    const curRank = TIER_SOURCE_RANK[curSrc] || 0;
    const nextRank = TIER_SOURCE_RANK[cleanSrc] || 0;
    if (nextRank < curRank) return false;
    if (rec.tier === cleanTier && rec.tierSource === cleanSrc) return false;
    rec.tier = cleanTier;
    rec.tierSource = cleanSrc;
    saveRaw(list);
    return true;
  }

  function deleteAccount(id) {
    if (id === DEFAULT_ID) {
      const err = new Error("Akun system 'default' tidak dapat dihapus. Nonaktifkan saja jika tidak dipakai.");
      err.code = "cannot_delete_default";
      err.status = 400;
      throw err;
    }
    const list = loadRaw();
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return false;
    const [removed] = list.splice(idx, 1);
    saveRaw(list);
    runtime.delete(id);

    if (removed.isolated && removed.profileDir) {
      const profilesRoot = path.resolve(config.profilesDir);
      const targetDir = path.resolve(removed.profileDir);
      if (targetDir.startsWith(profilesRoot + path.sep)) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch (err) {
          console.error(`[accounts] Failed removing profile dir ${targetDir}: ${err.message}`);
        }
      }
    }
    return true;
  }

  function isCoolingDown(id) {
    const rt = runtime.get(id);
    if (!rt) return false;
    if (rt.coolingDownUntil > Date.now()) return true;
    rt.coolingDownUntil = 0;
    rt.cooldownReason = "";
    return false;
  }

  function clearCooldown(id) {
    const rt = getRuntime(id);
    rt.coolingDownUntil = 0;
    rt.cooldownReason = "";
  }

  function incrementActive(id) {
    const rt = getRuntime(id);
    rt.activeRequests += 1;
    return rt.activeRequests;
  }

  function decrementActive(id) {
    const rt = getRuntime(id);
    rt.activeRequests = Math.max(0, rt.activeRequests - 1);
    return rt.activeRequests;
  }

  function getActiveCount(id) {
    return runtime.get(id)?.activeRequests || 0;
  }

  function markSuccess(id) {
    const rt = getRuntime(id);
    rt.lastError = "";
    rt.coolingDownUntil = 0;
    rt.cooldownReason = "";
    const list = loadRaw();
    const rec = list.find((a) => a.id === id);
    if (rec) {
      rec.lastUsedAt = new Date().toISOString();
      rec.totalRequests = Math.max(0, Number(rec.totalRequests || 0)) + 1;
      rec.lastError = "";
      saveRaw(list);
    }
  }

  function markError(id, errMessage, { cooldownSeconds = 0, isCooldown = false } = {}) {
    const cleanMsg = String(errMessage || "Error").slice(0, 1200);
    const rt = getRuntime(id);
    rt.lastError = cleanMsg;
    if (isCooldown && cooldownSeconds > 0) {
      rt.coolingDownUntil = Date.now() + cooldownSeconds * 1000;
      rt.cooldownReason = cleanMsg;
    }
    const list = loadRaw();
    const rec = list.find((a) => a.id === id);
    if (rec) {
      rec.lastUsedAt = new Date().toISOString();
      rec.totalRequests = Math.max(0, Number(rec.totalRequests || 0)) + 1;
      rec.lastError = cleanMsg;
      saveRaw(list);
    }
  }

  async function startLogin(id) {
    const rec = loadRaw().find((a) => a.id === id);
    if (!rec) {
      const err = new Error("Akun tidak ditemukan.");
      err.status = 404;
      throw err;
    }
    const homeDir = rec.isDefault ? config.defaultHome : rec.profileDir;
    if (!rec.isDefault) ensureProfileDirs(homeDir);
    clearPendingLogin(id);

    const env = { ...process.env };
    delete env.AGY_ROUTER_ADMIN_KEY;
    env.HOME = homeDir;
    env.NO_COLOR = "1";
    env.BROWSER = "echo";
    if (!rec.isDefault) {
      env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
      env.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
      env.XDG_CACHE_HOME = path.join(homeDir, ".cache");
    }

    const child = spawn(config.agyBin || "/usr/local/bin/agy", ["login", "--no-browser"], {
      cwd: homeDir,
      stdio: ["pipe", "pipe", "pipe"],
      env,
      shell: false,
    });

    const state = {
      child,
      output: "",
      url: "",
      closed: false,
      timer: setTimeout(() => {
        if (pendingLogins.get(id) === state) clearPendingLogin(id);
      }, 5 * 60 * 1000),
    };
    pendingLogins.set(id, state);

    const append = (chunk) => { state.output += chunk.toString(); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("close", () => { state.closed = true; });
    child.on("error", (err) => {
      state.output += `\nError: ${err.message}`;
      state.closed = true;
    });

    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      const m = state.output.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s\r\n]+/);
      if (m) {
        state.url = m[0];
        return {
          ok: true,
          accountId: rec.id,
          label: rec.label,
          url: state.url,
          expiresInSec: 300,
        };
      }
      if (state.closed) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    const rawOut = stripNoise(state.output).slice(-280);
    clearPendingLogin(id);
    const err = new Error(rawOut ? `Gagal membuat link login: ${rawOut}` : "Gagal mendapatkan URL login Google dari agy CLI.");
    err.status = 500;
    throw err;
  }

  async function completeLogin(id, codeOrUrl) {
    const cleanCode = String(codeOrUrl || "").trim().replace(/[\r\n]/g, "");
    if (cleanCode.length < 10) {
      const err = new Error("Kode otorisasi atau URL callback tidak valid.");
      err.status = 400;
      throw err;
    }
    const state = pendingLogins.get(id);
    if (!state || state.closed || state.child.killed) {
      const err = new Error("Sesi login belum dimulai atau kedaluwarsa. Klik Login ulang.");
      err.status = 400;
      throw err;
    }

    const startLen = state.output.length;
    try {
      state.child.stdin.write(`${cleanCode}\n`);
    } catch {
      clearPendingLogin(id);
      const err = new Error("Gagal mengirim kode ke proses agy login.");
      err.status = 500;
      throw err;
    }

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const tail = state.output.slice(startLen);
      if (/Signed in as [^\n]+/i.test(tail) || state.closed) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    const out = stripNoise(state.output.slice(startLen));
    clearPendingLogin(id);

    const rec = loadRaw().find((a) => a.id === id);
    const homeDir = rec ? (rec.isDefault ? config.defaultHome : rec.profileDir) : "";
    const meta = readTokenMeta(homeDir);
    const signedIn = out.match(/Signed in as [^\n]+/i);

    if (!signedIn && !meta.loggedIn) {
      const errLine = out.match(/Error:[^\n]+/i);
      const err = new Error(errLine ? errLine[0] : (out.slice(-220) || "Login gagal."));
      err.status = 400;
      throw err;
    }

    clearCooldown(id);
    return {
      ok: true,
      account: getAccount(id),
      email: meta.email,
      tier: meta.tier,
      message: signedIn ? signedIn[0].trim() : `Login berhasil${meta.email ? `: ${meta.email}` : ""}`,
    };
  }

  function cancelLogin(id) {
    clearPendingLogin(id);
    return { ok: true };
  }

  // Ensure default account exists at startup.
  loadRaw();

  return {
    DEFAULT_ID,
    listAccounts,
    getAccount,
    getAccountEnv,
    createAccount,
    updateAccount,
    setAccountTier,
    deleteAccount,
    startLogin,
    completeLogin,
    cancelLogin,
    isCoolingDown,
    clearCooldown,
    incrementActive,
    decrementActive,
    getActiveCount,
    markSuccess,
    markError,
  };
}
