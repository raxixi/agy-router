#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { loadDotEnvFile, parseDotEnv } from "../src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DATA_DIR = path.resolve(process.env.AGY_ROUTER_DATA_DIR || path.join(ROOT_DIR, "data"));
const ACCOUNTS_PATH = path.join(DATA_DIR, "accounts.json");
const PROFILES_DIR = path.join(DATA_DIR, "profiles");
const PID_PATH = path.join(DATA_DIR, "agy-router.pid");
const LOG_PATH = path.join(DATA_DIR, "agy-router.log");
const LOCAL_TOKEN_PATH = path.join(DATA_DIR, ".admin-token");
const SERVICE_NAME = "agy-router.service";
const SYSTEMD_UNIT_PATH = `/etc/systemd/system/${SERVICE_NAME}`;
const TOKEN_REL_PATH = path.join(".gemini", "antigravity-cli", "antigravity-oauth-token-unified");

const isTTY = Boolean(output.isTTY);
const C = isTTY
  ? {
      reset: "\x1b[0m",
      bold: "\x1b[1m",
      dim: "\x1b[2m",
      red: "\x1b[31m",
      green: "\x1b[32m",
      yellow: "\x1b[33m",
      blue: "\x1b[34m",
      magenta: "\x1b[35m",
      cyan: "\x1b[36m",
    }
  : {
      reset: "",
      bold: "",
      dim: "",
      red: "",
      green: "",
      yellow: "",
      blue: "",
      magenta: "",
      cyan: "",
    };

const info = (msg) => console.log(`${C.blue}[agy-router]${C.reset} ${msg}`);
const ok = (msg) => console.log(`${C.green}[ok]${C.reset} ${msg}`);
const warn = (msg) => console.log(`${C.yellow}[warn]${C.reset} ${msg}`);
const fail = (msg) => {
  console.error(`${C.red}[error]${C.reset} ${msg}`);
  process.exit(1);
};

function line(ch = "─", n = 48) {
  return ch.repeat(n);
}

function banner(title, subtitle = "") {
  const w = 48;
  console.log(`\n${C.cyan}╭${line("─", w)}╮${C.reset}`);
  const tPad = Math.max(0, w - 2 - title.length);
  console.log(`${C.cyan}│${C.reset} ${C.bold}${title}${C.reset}${" ".repeat(tPad)} ${C.cyan}│${C.reset}`);
  if (subtitle) {
    const s = subtitle.slice(0, w - 2);
    const sPad = Math.max(0, w - 2 - s.length);
    console.log(`${C.cyan}│${C.reset} ${C.dim}${s}${C.reset}${" ".repeat(sPad)} ${C.cyan}│${C.reset}`);
  }
  console.log(`${C.cyan}╰${line("─", w)}╯${C.reset}`);
}

function isTermux() {
  return Boolean(
    process.env.TERMUX_VERSION ||
      (process.env.PREFIX && process.env.PREFIX.includes("com.termux")),
  );
}

function platformLabel() {
  if (isTermux()) return "Termux / Android";
  return `${os.platform()} (${os.arch()})`;
}

function preferredBinDir() {
  if (process.env.PREFIX && fs.existsSync(path.join(process.env.PREFIX, "bin"))) {
    return path.join(process.env.PREFIX, "bin");
  }
  return "/usr/local/bin";
}

function readEnvMap() {
  try {
    if (!fs.existsSync(ENV_PATH)) return {};
    return parseDotEnv(fs.readFileSync(ENV_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeEnvMap(map) {
  const orderedKeys = [
    "AGY_ROUTER_ADMIN_KEY",
    "AGY_ROUTER_HOST",
    "AGY_ROUTER_PORT",
    "AGY_ROUTER_PUBLIC_URL",
    "AGY_BIN",
  ];
  const lines = [];
  const seen = new Set();
  for (const k of orderedKeys) {
    if (map[k] !== undefined) {
      lines.push(`${k}=${String(map[k]).trim()}`);
      seen.add(k);
    }
  }
  for (const [k, v] of Object.entries(map)) {
    if (!seen.has(k) && v !== undefined) {
      lines.push(`${k}=${String(v).trim()}`);
    }
  }
  fs.writeFileSync(ENV_PATH, lines.join("\n") + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(ENV_PATH, 0o600);
  } catch {}
}

function detectAgyBin() {
  const r = spawnSync(os.platform() === "win32" ? "where" : "which", ["agy"], {
    encoding: "utf8",
  });
  const found = String(r.stdout || "").trim().split(/\r?\n/)[0];
  if (found && fs.existsSync(found)) return found;
  const candidates = [
    process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "agy") : "",
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/usr/bin/agy",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0] || "agy";
}

function effectiveConfig() {
  const envMap = readEnvMap();
  return {
    envMap,
    adminKey: String(envMap.AGY_ROUTER_ADMIN_KEY || "").trim(),
    host: String(envMap.AGY_ROUTER_HOST || "127.0.0.1").trim() || "127.0.0.1",
    port: Number.parseInt(String(envMap.AGY_ROUTER_PORT || "8094"), 10) || 8094,
    publicUrl: String(envMap.AGY_ROUTER_PUBLIC_URL || "").trim(),
    agyBin: String(envMap.AGY_BIN || detectAgyBin()).trim(),
  };
}

function hasSystemdUnit() {
  return os.platform() === "linux" && !isTermux() && fs.existsSync(SYSTEMD_UNIT_PATH);
}

function canUseSystemctl() {
  if (!hasSystemdUnit()) return false;
  const r = spawnSync("which", ["systemctl"], { encoding: "utf8" });
  return r.status === 0;
}

function isSystemdActive() {
  if (!canUseSystemctl()) return false;
  const r = spawnSync("systemctl", ["is-active", SERVICE_NAME], { encoding: "utf8" });
  return String(r.stdout || "").trim() === "active";
}

function readPid() {
  try {
    if (!fs.existsSync(PID_PATH)) return null;
    const pid = Number.parseInt(fs.readFileSync(PID_PATH, "utf8").trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { stdio: "inherit", ...opts });
}

function maskSecret(s) {
  const str = String(s || "").trim();
  if (!str) return "(belum diatur)";
  if (str.length <= 8) return "*".repeat(str.length);
  return `${str.slice(0, 4)}...${str.slice(-4)} (${str.length} kar)`;
}

function removeStaleLocalToken() {
  try {
    if (fs.existsSync(LOCAL_TOKEN_PATH)) {
      fs.unlinkSync(LOCAL_TOKEN_PATH);
    }
  } catch {}
}

function generateAdminKey() {
  return crypto.randomBytes(24).toString("hex");
}

function ensureBinSymlink() {
  const src = path.join(ROOT_DIR, "bin", "agy-router.js");
  try {
    fs.chmodSync(src, 0o755);
  } catch {}
  const binDir = preferredBinDir();
  const linkPath = path.join(binDir, "agy-router");
  try {
    fs.accessSync(binDir, fs.constants.W_OK);
    try {
      if (fs.lstatSync(linkPath)) fs.unlinkSync(linkPath);
    } catch {}
    fs.symlinkSync(src, linkPath);
    return linkPath;
  } catch {
    return null;
  }
}

function loadAccounts() {
  try {
    if (!fs.existsSync(ACCOUNTS_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8"));
    return Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  } catch {
    return [];
  }
}

function saveAccounts(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify({ accounts: list }, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(ACCOUNTS_PATH, 0o600);
  } catch {}
}

function detectAgyWebVaults() {
  const candidates = [
    path.join(os.homedir(), "agy-web", "data", "agy_vault.json"),
    "/opt/agy-web/data/agy_vault.json",
    path.resolve(ROOT_DIR, "..", "agy-web", "data", "agy_vault.json"),
  ];
  const seen = new Set();
  const found = [];
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (fs.existsSync(abs)) found.push(abs);
  }
  return found;
}

function importFromVault(vaultPath) {
  if (!vaultPath || !fs.existsSync(vaultPath)) {
    throw new Error(`File vault tidak ditemukan: ${vaultPath}`);
  }
  const vault = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
  const vaultAccounts = Array.isArray(vault?.accounts) ? vault.accounts : [];
  if (vaultAccounts.length === 0) {
    return { added: [], skipped: [], total: 0 };
  }

  fs.mkdirSync(PROFILES_DIR, { recursive: true, mode: 0o700 });
  const existing = loadAccounts();
  const existingKeys = new Set(
    existing.map((a) => String(a.label || "").trim().toLowerCase()).filter(Boolean),
  );

  const added = [];
  const skipped = [];
  for (const a of vaultAccounts) {
    const email = String(a?.email || "").trim();
    const tokenJson = a?.tokenJson;
    if (!email || !tokenJson) {
      skipped.push(email || "(tanpa email)");
      continue;
    }
    const label = email.split("@")[0].trim() || email;
    if (existingKeys.has(label.toLowerCase()) || existingKeys.has(email.toLowerCase())) {
      skipped.push(email);
      continue;
    }
    const id = `acc-${crypto.randomBytes(4).toString("hex")}`;
    const profileDir = path.join(PROFILES_DIR, id);
    const tokPath = path.join(profileDir, TOKEN_REL_PATH);
    fs.mkdirSync(path.dirname(tokPath), { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(profileDir, 0o700);
      fs.chmodSync(path.join(profileDir, ".gemini"), 0o700);
      fs.chmodSync(path.dirname(tokPath), 0o700);
    } catch {}
    const tokText = typeof tokenJson === "string" ? tokenJson : JSON.stringify(tokenJson);
    fs.writeFileSync(tokPath, tokText, { mode: 0o600 });
    try {
      fs.chmodSync(tokPath, 0o600);
    } catch {}

    const rec = {
      id,
      label,
      isDefault: false,
      isolated: true,
      homeDir: profileDir,
      profileDir,
      enabled: false,
      priority: 50,
      weight: 10,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      totalRequests: 0,
      lastError: "",
    };
    if (a.tier) {
      rec.tier = a.tier;
      rec.tierSource = "agy-web";
    }
    existing.push(rec);
    existingKeys.add(label.toLowerCase());
    existingKeys.add(email.toLowerCase());
    added.push({ id, label, email, tier: a.tier || "" });
  }

  if (added.length > 0) saveAccounts(existing);
  return { added, skipped, total: vaultAccounts.length };
}

function buildSystemdUnit(cfg) {
  const nodeBin = process.execPath || "/usr/bin/node";
  return `[Unit]
Description=AGY Router — OpenAI & Anthropic Compatible Local API Router for Antigravity CLI
After=network.target

[Service]
Type=simple
WorkingDirectory=${ROOT_DIR}
ExecStart=${nodeBin} ${path.join(ROOT_DIR, "src", "server.js")}
Restart=on-failure
RestartSec=3

EnvironmentFile=-${ENV_PATH}
Environment=NODE_ENV=production
Environment=HOME=${process.env.HOME || "/root"}
Environment=AGY_ROUTER_HOST=${cfg.host}
Environment=AGY_ROUTER_PORT=${cfg.port}
Environment=AGY_ROUTER_DATA_DIR=${DATA_DIR}
Environment=AGY_BIN=${cfg.agyBin}

NoNewPrivileges=true
LimitNOFILE=65536
StandardOutput=journal
StandardError=journal
SyslogIdentifier=agy-router

[Install]
WantedBy=multi-user.target
`;
}

async function fetchHealth(host, port) {
  const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`http://${probeHost}:${port}/health`, { signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, url: `http://${probeHost}:${port}/health`, json };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      url: `http://${probeHost}:${port}/health`,
      error: e?.message || "offline",
    };
  } finally {
    clearTimeout(t);
  }
}

function cmdStart() {
  if (canUseSystemctl()) {
    info(`Menjalankan ${SERVICE_NAME} via systemd...`);
    const r = runCmd("systemctl", ["start", SERVICE_NAME]);
    if (r.status !== 0) fail("Gagal menjalankan service systemd.");
    ok("Service agy-router berjalan.");
    return;
  }
  const existing = readPid();
  if (existing) {
    ok(`agy-router sudah berjalan (PID ${existing}).`);
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadDotEnvFile(ENV_PATH, process.env);
  const logFd = fs.openSync(LOG_PATH, "a");
  const child = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server.js")], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env },
  });
  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_PATH, `${child.pid}\n`);
  ok(`agy-router berjalan di background (PID ${child.pid}, log: ${LOG_PATH}).`);
}

function cmdStop() {
  if (canUseSystemctl()) {
    info(`Menghentikan ${SERVICE_NAME}...`);
    const r = runCmd("systemctl", ["stop", SERVICE_NAME]);
    if (r.status !== 0) fail("Gagal menghentikan service systemd.");
    ok("Service agy-router dihentikan.");
    return;
  }
  const pid = readPid();
  if (!pid) {
    info("agy-router sedang tidak berjalan.");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    try {
      fs.unlinkSync(PID_PATH);
    } catch {}
    ok(`agy-router (PID ${pid}) dihentikan.`);
  } catch (e) {
    fail(`Gagal menghentikan PID ${pid}: ${e.message}`);
  }
}

function cmdRestart() {
  if (canUseSystemctl()) {
    info(`Me-restart ${SERVICE_NAME}...`);
    const r = runCmd("systemctl", ["restart", SERVICE_NAME]);
    if (r.status !== 0) fail("Gagal me-restart service systemd.");
    ok("Service agy-router berhasil di-restart.");
    return;
  }
  cmdStop();
  cmdStart();
}

async function cmdStatus() {
  const cfg = effectiveConfig();
  const sysd = isSystemdActive();
  const pid = readPid();
  const health = await fetchHealth(cfg.host, cfg.port);
  const accounts = loadAccounts();
  const enabledCount = accounts.filter((a) => a.enabled).length;

  banner("AGY Router Status", `${platformLabel()} · Node ${process.version}`);
  console.log(`  Service   : ${sysd ? `${C.green}● active (systemd)${C.reset}` : pid ? `${C.green}● running (PID ${pid})${C.reset}` : `${C.red}○ stopped${C.reset}`}`);
  console.log(`  Listen    : http://${cfg.host}:${cfg.port}`);
  console.log(`  Public URL: ${cfg.publicUrl || `${C.dim}(belum diatur)${C.reset}`}`);
  console.log(`  Health    : ${health.ok ? `${C.green}HTTP ${health.status} OK${C.reset}` : `${C.red}offline (${health.error || health.status})${C.reset}`}`);
  console.log(`  Akun      : ${C.cyan}${accounts.length} total${C.reset} (${enabledCount} aktif)`);
  console.log(`  Admin Key : ${cfg.adminKey ? `${C.green}${maskSecret(cfg.adminKey)}${C.reset}` : `${C.yellow}(kosong — pakai data/.admin-token jika ada)${C.reset}`}`);
  console.log(`  agy CLI   : ${fs.existsSync(cfg.agyBin) ? `${C.green}${cfg.agyBin}${C.reset}` : `${C.red}tidak ditemukan (${cfg.agyBin})${C.reset}`}`);
  console.log(`  Config    : ${ENV_PATH}`);
  if (fs.existsSync(LOCAL_TOKEN_PATH)) {
    console.log(`  ${C.yellow}Catatan${C.reset}   : Ada file lama .admin-token. Jalankan ${C.cyan}agy-router key reset${C.reset} untuk menyamakan.`);
  }
  console.log(`\n  Lihat Admin Key penuh: ${C.cyan}agy-router key${C.reset}`);
  console.log(`  Daftar akun          : ${C.cyan}agy-router accounts${C.reset}\n`);
}

function cmdAccounts() {
  const accounts = loadAccounts();
  banner("Daftar Akun AGY Router", `${accounts.length} akun terdaftar`);
  if (accounts.length === 0) {
    console.log(`\n  ${C.dim}Belum ada akun. Import dari AGY Web dengan:${C.reset}`);
    console.log(`    ${C.cyan}agy-router import${C.reset}\n`);
    return;
  }
  console.log("");
  for (const a of accounts) {
    const status = a.enabled ? `${C.green}AKTIF${C.reset}` : `${C.dim}nonaktif${C.reset}`;
    const tier = a.tier ? ` ${C.magenta}[${a.tier}]${C.reset}` : "";
    const reqs = Number(a.totalRequests || 0);
    const kind = a.isDefault ? `${C.dim}(system)${C.reset}` : `${C.dim}(isolated)${C.reset}`;
    console.log(`  • ${C.bold}${a.label}${C.reset}${tier} ${kind}`);
    console.log(`    ID: ${C.dim}${a.id}${C.reset}  |  Status: ${status}  |  Req: ${reqs}`);
  }
  console.log(`\n  Import akun dari AGY Web: ${C.cyan}agy-router import${C.reset}\n`);
}

function cmdImport(args) {
  const customPath = args[0] ? path.resolve(args[0]) : "";
  const vaults = customPath ? [customPath] : detectAgyWebVaults();
  if (vaults.length === 0) {
    fail("Tidak menemukan agy_vault.json. Kirim path manual: agy-router import <path/ke/agy_vault.json>");
  }
  const target = vaults[0];
  info(`Membaca vault dari ${target}...`);
  const res = importFromVault(target);
  if (res.added.length > 0) {
    ok(`${res.added.length} akun baru berhasil di-import (chmod 0600):`);
    for (const a of res.added) {
      console.log(`  ${C.green}+${C.reset} ${a.label} (${a.email})${a.tier ? ` [${a.tier}]` : ""} → ${C.dim}${a.id}${C.reset}`);
    }
  } else {
    info("Tidak ada akun baru untuk di-import.");
  }
  if (res.skipped.length > 0) {
    console.log(`  ${C.dim}Dilewati (sudah ada/kosong): ${res.skipped.length}${C.reset}`);
  }
  console.log(`\n  Catatan: akun baru disimpan ${C.dim}nonaktif${C.reset} agar tidak bentrok dengan mode single-active. Aktifkan lewat Web UI.\n`);
}

function cmdKey(args) {
  const sub = String(args[0] || "show").toLowerCase();
  const cfg = effectiveConfig();

  if (sub === "show" || sub === "get") {
    if (cfg.adminKey) {
      console.log(`\n${C.bold}AGY Router Admin Key${C.reset} (sumber: ${ENV_PATH}):`);
      console.log(`  ${C.green}${cfg.adminKey}${C.reset}\n`);
      console.log(`Header API: ${C.dim}x-admin-key: ${cfg.adminKey}${C.reset}\n`);
    } else if (fs.existsSync(LOCAL_TOKEN_PATH)) {
      const tok = fs.readFileSync(LOCAL_TOKEN_PATH, "utf8").trim();
      console.log(`\n${C.bold}Admin Token Lokal${C.reset} (sumber: ${LOCAL_TOKEN_PATH}):`);
      console.log(`  ${C.yellow}${tok}${C.reset}\n`);
      console.log(`Tips: jalankan ${C.cyan}agy-router key reset${C.reset} agar tersimpan permanen di .env.\n`);
    } else {
      warn("Admin Key belum diatur di .env. Jalankan: agy-router key reset");
    }
    return;
  }

  if (sub === "reset" || sub === "rotate" || sub === "new") {
    const nextKey = generateAdminKey();
    const map = { ...cfg.envMap, AGY_ROUTER_ADMIN_KEY: nextKey };
    if (!map.AGY_ROUTER_HOST) map.AGY_ROUTER_HOST = cfg.host;
    if (!map.AGY_ROUTER_PORT) map.AGY_ROUTER_PORT = String(cfg.port);
    writeEnvMap(map);
    removeStaleLocalToken();
    ok(`Admin Key baru disimpan ke ${ENV_PATH} (chmod 0600).`);
    console.log(`\n  Admin Key Baru: ${C.bold}${C.green}${nextKey}${C.reset}\n`);
    if (isSystemdActive() || readPid()) cmdRestart();
    return;
  }

  if (sub === "set") {
    const custom = String(args.slice(1).join(" ")).trim();
    if (custom.length < 8) fail("Admin Key minimal 8 karakter.");
    const map = { ...cfg.envMap, AGY_ROUTER_ADMIN_KEY: custom };
    if (!map.AGY_ROUTER_HOST) map.AGY_ROUTER_HOST = cfg.host;
    if (!map.AGY_ROUTER_PORT) map.AGY_ROUTER_PORT = String(cfg.port);
    writeEnvMap(map);
    removeStaleLocalToken();
    ok(`Admin Key kustom disimpan ke ${ENV_PATH} (chmod 0600).`);
    if (isSystemdActive() || readPid()) cmdRestart();
    return;
  }

  fail(`Subcommand tidak dikenal: 'agy-router key ${sub}'. Gunakan: show | reset | set <key>`);
}

function cmdLogs(args) {
  const follow = args.includes("-f") || args.includes("--follow");
  const nIdx = args.indexOf("-n");
  const lines = nIdx >= 0 && args[nIdx + 1] ? String(Number.parseInt(args[nIdx + 1], 10) || 60) : "60";
  if (canUseSystemctl()) {
    const jArgs = ["-u", SERVICE_NAME, "--no-pager", "-n", lines];
    if (follow) jArgs.push("-f");
    runCmd("journalctl", jArgs);
    return;
  }
  if (!fs.existsSync(LOG_PATH)) {
    info(`Belum ada file log di ${LOG_PATH}.`);
    return;
  }
  const tArgs = ["-n", lines];
  if (follow) tArgs.push("-f");
  tArgs.push(LOG_PATH);
  runCmd("tail", tArgs);
}

function cmdEnv() {
  const cfg = effectiveConfig();
  banner("AGY Router Environment", ROOT_DIR);
  console.log(`  Platform              : ${platformLabel()}`);
  console.log(`  CLI Symlink           : ${path.join(preferredBinDir(), "agy-router")}`);
  console.log(`  ENV_PATH              : ${ENV_PATH} (${fs.existsSync(ENV_PATH) ? "ada" : "tidak ada"})`);
  console.log(`  DATA_DIR              : ${DATA_DIR}`);
  console.log(`  SYSTEMD_UNIT          : ${SYSTEMD_UNIT_PATH} (${hasSystemdUnit() ? "terpasang" : "tidak"})`);
  console.log(`  AGY_ROUTER_HOST       : ${cfg.host}`);
  console.log(`  AGY_ROUTER_PORT       : ${cfg.port}`);
  console.log(`  AGY_ROUTER_PUBLIC_URL : ${cfg.publicUrl || "(kosong)"}`);
  console.log(`  AGY_BIN               : ${cfg.agyBin}`);
  console.log(`  AGY_ROUTER_ADMIN_KEY  : ${maskSecret(cfg.adminKey)}\n`);
}

async function cmdTunnel(args) {
  const sub = String(args[0] || "status").toLowerCase();
  const cfg = effectiveConfig();
  const probeHost = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
  const headers = { "Content-Type": "application/json" };
  if (cfg.adminKey) headers["x-admin-key"] = cfg.adminKey;
  const base = `http://${probeHost}:${cfg.port}`;

  try {
    let url = `${base}/api/tunnel`;
    let method = "GET";
    if (sub === "start") {
      url = `${base}/api/tunnel/start`;
      method = "POST";
    } else if (sub === "stop") {
      url = `${base}/api/tunnel/stop`;
      method = "POST";
    } else if (sub !== "status") {
      fail(`Gunakan: agy-router tunnel [status|start|stop]`);
    }
    const res = await fetch(url, { method, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) fail(data.error || `HTTP ${res.status}`);
    if (data.url) {
      ok(`Quick Tunnel aktif: ${C.cyan}${data.url}${C.reset}`);
    } else {
      info(`Quick Tunnel: ${data.running ? "berjalan" : "mati"}${data.error ? ` (${data.error})` : ""}`);
    }
  } catch (e) {
    fail(`Gagal menghubungi ${base}: ${e.message}`);
  }
}

async function askYesNo(rl, prompt, defaultYes = true) {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const ans = (await rl.question(`${prompt} ${C.dim}${hint}${C.reset}: `)).trim().toLowerCase();
  if (!ans) return defaultYes;
  return ans === "y" || ans === "ya" || ans === "yes";
}

async function cmdSetup(existingRl = null) {
  const linked = ensureBinSymlink();
  const cfg = effectiveConfig();
  const accounts = loadAccounts();
  const vaults = detectAgyWebVaults();
  const rl = existingRl || readline.createInterface({ input, output });

  try {
    banner("Setup Interaktif AGY Router", `${platformLabel()} · Node ${process.version}`);
    console.log(`  ${C.dim}Binary agy${C.reset} : ${fs.existsSync(cfg.agyBin) ? `${C.green}✓ ${cfg.agyBin}${C.reset}` : `${C.yellow}! tidak ditemukan (${cfg.agyBin})${C.reset}`}`);
    console.log(`  ${C.dim}Akun aktif${C.reset} : ${accounts.length} terdaftar`);
    if (linked) console.log(`  ${C.dim}CLI path${C.reset}   : ${C.green}${linked}${C.reset}`);

    console.log(`\n${C.bold}1) Jaringan${C.reset}`);
    const host = (await rl.question(`   Host listen ${C.dim}[${cfg.host}]${C.reset}: `)).trim() || cfg.host;

    let port = cfg.port;
    while (true) {
      const portRaw = (await rl.question(`   Port ${C.dim}[${cfg.port}]${C.reset}: `)).trim();
      if (!portRaw) break;
      const parsed = Number.parseInt(portRaw, 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
        break;
      }
      warn("   Port tidak valid. Masukkan angka 1–65535.");
    }

    console.log(`\n${C.bold}2) Keamanan (Admin Key)${C.reset}`);
    let adminKey = cfg.adminKey;
    if (adminKey) {
      console.log(`   Saat ini: ${C.green}${maskSecret(adminKey)}${C.reset}`);
      console.log(`   ${C.cyan}[1]${C.reset} Pertahankan key saat ini (default)`);
      console.log(`   ${C.cyan}[2]${C.reset} Buat key acak baru (48 kar)`);
      console.log(`   ${C.cyan}[3]${C.reset} Ketik key kustom (min 8 kar)`);
      const choice = (await rl.question(`   Pilih ${C.dim}[1]${C.reset}: `)).trim() || "1";
      if (choice === "2") {
        adminKey = generateAdminKey();
      } else if (choice === "3") {
        while (true) {
          const custom = (await rl.question("   Masukkan Admin Key kustom: ")).trim();
          if (custom.length >= 8) {
            adminKey = custom;
            break;
          }
          warn("   Admin Key minimal 8 karakter.");
        }
      }
    } else {
      console.log(`   ${C.cyan}[1]${C.reset} Buat key acak otomatis (default)`);
      console.log(`   ${C.cyan}[2]${C.reset} Ketik key kustom (min 8 kar)`);
      const choice = (await rl.question(`   Pilih ${C.dim}[1]${C.reset}: `)).trim() || "1";
      if (choice === "2") {
        while (true) {
          const custom = (await rl.question("   Masukkan Admin Key kustom: ")).trim();
          if (custom.length >= 8) {
            adminKey = custom;
            break;
          }
          warn("   Admin Key minimal 8 karakter.");
        }
      } else {
        adminKey = generateAdminKey();
      }
    }

    console.log(`\n${C.bold}3) Akses Publik & Binary${C.reset}`);
    const pubAns = (await rl.question(`   Public URL opsional ${C.dim}[${cfg.publicUrl || "kosong"}]${C.reset}: `)).trim();
    const publicUrl = pubAns || cfg.publicUrl;
    const agyBin = (await rl.question(`   Path binary agy ${C.dim}[${cfg.agyBin}]${C.reset}: `)).trim() || cfg.agyBin;

    writeEnvMap({
      ...cfg.envMap,
      AGY_ROUTER_ADMIN_KEY: adminKey,
      AGY_ROUTER_HOST: host,
      AGY_ROUTER_PORT: String(port),
      AGY_ROUTER_PUBLIC_URL: publicUrl,
      AGY_BIN: agyBin,
    });
    removeStaleLocalToken();
    ok(`Konfigurasi tersimpan di ${ENV_PATH} (chmod 0600).`);

    if (vaults.length > 0) {
      console.log(`\n${C.bold}4) Import Akun AGY Web${C.reset}`);
      console.log(`   Ditemukan vault: ${C.cyan}${vaults[0]}${C.reset}`);
      if (await askYesNo(rl, "   Import akun baru dari AGY Web sekarang?", true)) {
        const res = importFromVault(vaults[0]);
        if (res.added.length > 0) ok(`${res.added.length} akun baru ditambahkan.`);
        else info(`Semua akun sudah ada (${res.skipped.length} dilewati).`);
      }
    }

    console.log(`\n${C.bold}5) Jalankan Service${C.reset}`);
    const isRoot = process.getuid ? process.getuid() === 0 : false;
    const hasSysctl = !isTermux() && spawnSync("which", ["systemctl"], { encoding: "utf8" }).status === 0;
    if (isRoot && hasSysctl) {
      if (await askYesNo(rl, "   Pasang/perbarui & jalankan service systemd sekarang?", true)) {
        fs.writeFileSync(SYSTEMD_UNIT_PATH, buildSystemdUnit({ host, port, agyBin }));
        runCmd("systemctl", ["daemon-reload"]);
        runCmd("systemctl", ["enable", "--now", SERVICE_NAME]);
        runCmd("systemctl", ["restart", SERVICE_NAME]);
        ok(`${SERVICE_NAME} aktif & otomatis jalan saat boot.`);
      }
    } else if (await askYesNo(rl, "   Jalankan / restart AGY Router di background sekarang?", true)) {
      cmdRestart();
    }

    banner("Setup Selesai", `http://${host}:${port}`);
    console.log(`  Lokal     : ${C.cyan}http://${host}:${port}${C.reset}`);
    if (publicUrl) console.log(`  Publik    : ${C.cyan}${publicUrl}${C.reset}`);
    console.log(`  Admin Key : ${C.bold}${C.green}${adminKey}${C.reset}`);
    console.log(`\n  Perintah cepat:`);
    console.log(`    ${C.cyan}agy-router${C.reset}           Buka menu interaktif`);
    console.log(`    ${C.cyan}agy-router status${C.reset}    Cek status, health & jumlah akun`);
    console.log(`    ${C.cyan}agy-router accounts${C.reset}  Lihat daftar akun`);
    console.log(`    ${C.cyan}agy-router key${C.reset}       Lihat Admin Key kapan saja`);
    console.log(`    ${C.cyan}agy-router logs -f${C.reset}   Pantau log real-time\n`);
  } finally {
    if (!existingRl) rl.close();
  }
}

async function cmdMenu() {
  if (!isTTY) {
    cmdHelp();
    return;
  }
  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const cfg = effectiveConfig();
      const sysd = isSystemdActive();
      const pid = readPid();
      const running = sysd || Boolean(pid);
      const accounts = loadAccounts();
      const stateTag = running ? `${C.green}● RUNNING${C.reset}` : `${C.red}○ STOPPED${C.reset}`;

      banner("AGY Router", `${platformLabel()} · :${cfg.port} · ${accounts.length} akun`);
      console.log(`  Status: ${stateTag}  ${C.dim}(http://${cfg.host}:${cfg.port})${C.reset}\n`);
      console.log(`  ${C.cyan}[1]${C.reset} Setup Wizard interaktif (.env, key, import)`);
      console.log(`  ${C.cyan}[2]${C.reset} ${running ? "Restart" : "Start"} service`);
      console.log(`  ${C.cyan}[3]${C.reset} Stop service`);
      console.log(`  ${C.cyan}[4]${C.reset} Cek Status & Health`);
      console.log(`  ${C.cyan}[5]${C.reset} Lihat / Reset Admin Key`);
      console.log(`  ${C.cyan}[6]${C.reset} Daftar Akun / Import dari AGY Web`);
      console.log(`  ${C.cyan}[7]${C.reset} Cloudflare Quick Tunnel (status/start/stop)`);
      console.log(`  ${C.cyan}[8]${C.reset} Lihat Log (40 baris terakhir)`);
      console.log(`  ${C.cyan}[9]${C.reset} Update dari GitHub`);
      console.log(`  ${C.cyan}[0]${C.reset} Keluar\n`);

      const pick = (await rl.question(`Pilih menu ${C.dim}[0-9]${C.reset}: `)).trim();
      if (pick === "0" || pick.toLowerCase() === "q" || pick.toLowerCase() === "exit") {
        console.log("");
        break;
      }
      if (pick === "1") await cmdSetup(rl);
      else if (pick === "2") (running ? cmdRestart() : cmdStart());
      else if (pick === "3") cmdStop();
      else if (pick === "4") await cmdStatus();
      else if (pick === "5") {
        const sub = (await rl.question(`  [s] Lihat key penuh / [r] Reset acak baru ${C.dim}[s]${C.reset}: `)).trim().toLowerCase();
        cmdKey([sub === "r" ? "reset" : "show"]);
      } else if (pick === "6") {
        cmdAccounts();
        const vaults = detectAgyWebVaults();
        if (vaults.length > 0 && (await askYesNo(rl, "  Import akun baru dari AGY Web sekarang?", false))) {
          cmdImport([vaults[0]]);
        }
      } else if (pick === "7") {
        const sub = (await rl.question(`  Tunnel: [s] status / [1] start / [0] stop ${C.dim}[s]${C.reset}: `)).trim().toLowerCase();
        const action = sub === "1" || sub === "start" ? "start" : sub === "0" || sub === "stop" ? "stop" : "status";
        try {
          await cmdTunnel([action]);
        } catch {}
      } else if (pick === "8") {
        cmdLogs(["-n", "40"]);
      } else if (pick === "9") {
        cmdUpdate();
      } else {
        warn("Pilihan tidak valid.");
      }

      await rl.question(`${C.dim}Tekan Enter untuk kembali ke menu...${C.reset}`);
    }
  } finally {
    rl.close();
  }
}

function cmdUpdate() {
  info(`Memperbarui repo di ${ROOT_DIR}...`);
  const r = runCmd("git", ["-C", ROOT_DIR, "pull", "--ff-only"]);
  if (r.status !== 0) fail("git pull gagal.");
  ensureBinSymlink();
  if (isSystemdActive() || readPid()) cmdRestart();
  ok("Update selesai.");
}

function cmdHelp() {
  console.log(`
${C.bold}AGY Router CLI${C.reset}

Penggunaan:
  ${C.cyan}agy-router${C.reset}                             Menu interaktif (saat di terminal)
  ${C.cyan}agy-router setup${C.reset}                       Wizard setup interaktif (.env, key, import)
  ${C.cyan}agy-router start | stop | restart${C.reset}      Kontrol service
  ${C.cyan}agy-router status${C.reset}                      Status service, port, health & akun
  ${C.cyan}agy-router accounts${C.reset}                    Daftar akun terdaftar
  ${C.cyan}agy-router import [vault.json]${C.reset}         Import akun dari AGY Web (auto-detek)
  ${C.cyan}agy-router key [show|reset|set <key>]${C.reset}  Kelola Admin Key
  ${C.cyan}agy-router logs [-f] [-n 100]${C.reset}          Lihat log service
  ${C.cyan}agy-router tunnel [status|start|stop]${C.reset}  Kontrol Cloudflare Quick Tunnel
  ${C.cyan}agy-router env${C.reset}                         Lihat lokasi file & konfigurasi aktif
  ${C.cyan}agy-router update${C.reset}                      Pull update terbaru & restart
  ${C.cyan}agy-router help${C.reset}                        Tampilkan bantuan ini
`);
}

async function main() {
  const [, , rawCmd = "", ...rest] = process.argv;
  const cmd = rawCmd.toLowerCase();
  switch (cmd) {
    case "":
    case "menu":
      await cmdMenu();
      break;
    case "setup":
    case "init":
      await cmdSetup();
      break;
    case "start":
      cmdStart();
      break;
    case "stop":
      cmdStop();
      break;
    case "restart":
    case "reload":
      cmdRestart();
      break;
    case "status":
    case "health":
      await cmdStatus();
      break;
    case "accounts":
    case "account":
    case "list":
      cmdAccounts();
      break;
    case "import":
      cmdImport(rest);
      break;
    case "key":
    case "admin-key":
    case "token":
      cmdKey(rest);
      break;
    case "logs":
    case "log":
      cmdLogs(rest);
      break;
    case "env":
    case "config":
      cmdEnv();
      break;
    case "tunnel":
      await cmdTunnel(rest);
      break;
    case "update":
      cmdUpdate();
      break;
    case "help":
    case "-h":
    case "--help":
      cmdHelp();
      break;
    default:
      warn(`Perintah tidak dikenal: ${rawCmd}`);
      cmdHelp();
      process.exit(1);
  }
}

main().catch((err) => fail(err?.message || String(err)));
