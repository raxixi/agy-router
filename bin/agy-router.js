#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { loadDotEnvFile, parseDotEnv } from "../src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DATA_DIR = path.resolve(process.env.AGY_ROUTER_DATA_DIR || path.join(ROOT_DIR, "data"));
const PID_PATH = path.join(DATA_DIR, "agy-router.pid");
const LOG_PATH = path.join(DATA_DIR, "agy-router.log");
const LOCAL_TOKEN_PATH = path.join(DATA_DIR, ".admin-token");
const SERVICE_NAME = "agy-router.service";
const SYSTEMD_UNIT_PATH = `/etc/systemd/system/${SERVICE_NAME}`;
const BIN_LINK_PATH = "/usr/local/bin/agy-router";

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

const info = (msg) => console.log(`${C.blue}[agy-router]${C.reset} ${msg}`);
const ok = (msg) => console.log(`${C.green}[ok]${C.reset} ${msg}`);
const warn = (msg) => console.log(`${C.yellow}[warn]${C.reset} ${msg}`);
const fail = (msg) => {
  console.error(`${C.red}[error]${C.reset} ${msg}`);
  process.exit(1);
};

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
  try { fs.chmodSync(ENV_PATH, 0o600); } catch {}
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

function detectAgyBin() {
  const r = spawnSync("which", ["agy"], { encoding: "utf8" });
  const found = String(r.stdout || "").trim().split("\n")[0];
  if (found && fs.existsSync(found)) return found;
  if (fs.existsSync("/usr/local/bin/agy")) return "/usr/local/bin/agy";
  return "/usr/local/bin/agy";
}

function hasSystemdUnit() {
  return fs.existsSync(SYSTEMD_UNIT_PATH);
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
  if (process.getuid && process.getuid() === 0) {
    try {
      fs.symlinkSync(src, BIN_LINK_PATH);
    } catch (e) {
      if (e?.code === "EEXIST") {
        try {
          fs.unlinkSync(BIN_LINK_PATH);
          fs.symlinkSync(src, BIN_LINK_PATH);
        } catch {}
      }
    }
  }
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
  const t = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`http://${probeHost}:${port}/health`, { signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, url: `http://${probeHost}:${port}/health`, json };
  } catch (e) {
    return { ok: false, status: 0, url: `http://${probeHost}:${port}/health`, error: e?.message || "offline" };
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
    try { fs.unlinkSync(PID_PATH); } catch {}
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

  console.log(`\n${C.bold}AGY Router Status${C.reset}`);
  console.log(`  Service   : ${sysd ? `${C.green}active (systemd)${C.reset}` : pid ? `${C.green}running (PID ${pid})${C.reset}` : `${C.red}stopped${C.reset}`}`);
  console.log(`  Listen    : http://${cfg.host}:${cfg.port}`);
  console.log(`  Public URL: ${cfg.publicUrl || `${C.dim}(belum diatur)${C.reset}`}`);
  console.log(`  Health    : ${health.ok ? `${C.green}HTTP ${health.status} OK${C.reset}` : `${C.red}offline (${health.error || health.status})${C.reset}`}`);
  console.log(`  Admin Key : ${cfg.adminKey ? `${C.green}${maskSecret(cfg.adminKey)}${C.reset}` : `${C.yellow}(kosong — pakai data/.admin-token jika ada)${C.reset}`}`);
  console.log(`  agy CLI   : ${fs.existsSync(cfg.agyBin) ? `${C.green}${cfg.agyBin}${C.reset}` : `${C.red}tidak ditemukan (${cfg.agyBin})${C.reset}`}`);
  console.log(`  Config    : ${ENV_PATH}`);
  if (fs.existsSync(LOCAL_TOKEN_PATH)) {
    console.log(`  ${C.yellow}Catatan${C.reset}   : Ada file lama ${LOCAL_TOKEN_PATH}. Jalankan 'agy-router key reset' jika ingin menyamakan.`);
  }
  console.log(`\n  Lihat Admin Key penuh: ${C.cyan}agy-router key${C.reset}\n`);
}

function cmdKey(args) {
  const sub = String(args[0] || "show").toLowerCase();
  const cfg = effectiveConfig();

  if (sub === "show" || sub === "get") {
    if (cfg.adminKey) {
      console.log(`\n${C.bold}AGY Router Admin Key${C.reset} (sumber: ${ENV_PATH}):`);
      console.log(`  ${C.green}${cfg.adminKey}${C.reset}\n`);
      console.log(`Pakai di web UI login atau header: ${C.dim}x-admin-key: ${cfg.adminKey}${C.reset}\n`);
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
  console.log(`\n${C.bold}AGY Router Environment${C.reset}`);
  console.log(`  ROOT_DIR              : ${ROOT_DIR}`);
  console.log(`  ENV_PATH              : ${ENV_PATH} (${fs.existsSync(ENV_PATH) ? "ada" : "tidak ada"})`);
  console.log(`  DATA_DIR              : ${DATA_DIR}`);
  console.log(`  SYSTEMD_UNIT          : ${SYSTEMD_UNIT_PATH} (${hasSystemdUnit() ? "terpasang" : "belum"})`);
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

async function cmdSetup() {
  ensureBinSymlink();
  const cfg = effectiveConfig();
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\n${C.bold}${C.cyan}=== Setup Interaktif AGY Router ===${C.reset}\n`);
    const host = (await rl.question(`Host listen [${cfg.host}]: `)).trim() || cfg.host;
    const portRaw = (await rl.question(`Port [${cfg.port}]: `)).trim();
    const port = portRaw ? Number.parseInt(portRaw, 10) : cfg.port;
    if (!Number.isFinite(port) || port < 1 || port > 65535) fail("Port tidak valid (1-65535).");

    const hasKey = Boolean(cfg.adminKey);
    const keyPrompt = hasKey
      ? `Admin Key [Enter = pertahankan, 'new' = acak baru, atau ketik kustom]: `
      : `Admin Key [Enter = acak baru otomatis, atau ketik kustom min 8 kar]: `;
    const keyAns = (await rl.question(keyPrompt)).trim();
    let adminKey = cfg.adminKey;
    if (!keyAns) {
      if (!adminKey) adminKey = generateAdminKey();
    } else if (keyAns.toLowerCase() === "new" || keyAns.toLowerCase() === "reset") {
      adminKey = generateAdminKey();
    } else if (keyAns.length < 8) {
      fail("Admin Key kustom minimal 8 karakter.");
    } else {
      adminKey = keyAns;
    }

    const pubPrompt = cfg.publicUrl
      ? `Public URL opsional [${cfg.publicUrl}]: `
      : `Public URL opsional (mis. https://router.domain.com, Enter = kosong): `;
    const pubAns = (await rl.question(pubPrompt)).trim();
    const publicUrl = pubAns || cfg.publicUrl;

    const agyBin = (await rl.question(`Path binary agy [${cfg.agyBin}]: `)).trim() || cfg.agyBin;

    const nextMap = {
      ...cfg.envMap,
      AGY_ROUTER_ADMIN_KEY: adminKey,
      AGY_ROUTER_HOST: host,
      AGY_ROUTER_PORT: String(port),
      AGY_ROUTER_PUBLIC_URL: publicUrl,
      AGY_BIN: agyBin,
    };
    writeEnvMap(nextMap);
    removeStaleLocalToken();
    ok(`Konfigurasi tersimpan di ${ENV_PATH} (chmod 0600).`);

    const isRoot = process.getuid ? process.getuid() === 0 : false;
    const hasSysctl = spawnSync("which", ["systemctl"], { encoding: "utf8" }).status === 0;
    if (isRoot && hasSysctl) {
      const installSvc = (await rl.question("Pasang/perbarui & jalankan service systemd sekarang? [Y/n]: ")).trim().toLowerCase();
      if (installSvc === "" || installSvc === "y" || installSvc === "ya") {
        fs.writeFileSync(SYSTEMD_UNIT_PATH, buildSystemdUnit({ host, port, agyBin }));
        runCmd("systemctl", ["daemon-reload"]);
        runCmd("systemctl", ["enable", "--now", SERVICE_NAME]);
        runCmd("systemctl", ["restart", SERVICE_NAME]);
        ok(`${SERVICE_NAME} aktif & otomatis jalan saat boot.`);
      }
    } else {
      const startNow = (await rl.question("Jalankan AGY Router di background sekarang? [Y/n]: ")).trim().toLowerCase();
      if (startNow === "" || startNow === "y" || startNow === "ya") {
        cmdRestart();
      }
    }

    console.log(`\n${C.bold}${C.green}=== Setup Selesai ===${C.reset}`);
    console.log(`  Lokal     : http://${host}:${port}`);
    if (publicUrl) console.log(`  Publik    : ${publicUrl}`);
    console.log(`  Admin Key : ${C.bold}${adminKey}${C.reset}`);
    console.log(`\nPerintah berguna:`);
    console.log(`  ${C.cyan}agy-router status${C.reset}   Cek status & health`);
    console.log(`  ${C.cyan}agy-router key${C.reset}      Lihat Admin Key kapan saja`);
    console.log(`  ${C.cyan}agy-router logs -f${C.reset}  Lihat log real-time`);
    console.log(`  ${C.cyan}agy-router restart${C.reset}  Restart service\n`);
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
  ${C.cyan}agy-router setup${C.reset}                 Wizard setup interaktif (.env, admin key, systemd)
  ${C.cyan}agy-router start${C.reset}                 Jalankan service
  ${C.cyan}agy-router stop${C.reset}                  Hentikan service
  ${C.cyan}agy-router restart${C.reset}               Restart service
  ${C.cyan}agy-router status${C.reset}                Status service, port, health & admin key
  ${C.cyan}agy-router key${C.reset}                   Tampilkan Admin Key aktif
  ${C.cyan}agy-router key reset${C.reset}             Buat Admin Key acak baru & restart otomatis
  ${C.cyan}agy-router key set <key>${C.reset}         Atur Admin Key kustom & restart otomatis
  ${C.cyan}agy-router logs [-f] [-n 100]${C.reset}    Lihat log service
  ${C.cyan}agy-router tunnel [status|start|stop]${C.reset}  Kontrol Cloudflare Quick Tunnel
  ${C.cyan}agy-router env${C.reset}                   Lihat lokasi file & konfigurasi aktif
  ${C.cyan}agy-router update${C.reset}                Pull update terbaru & restart
  ${C.cyan}agy-router help${C.reset}                  Tampilkan bantuan ini
`);
}

async function main() {
  const [, , rawCmd = "help", ...rest] = process.argv;
  const cmd = rawCmd.toLowerCase();
  switch (cmd) {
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
