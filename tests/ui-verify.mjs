import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config.js";
import { createRouterServer } from "../src/server.js";

const CHROME_BIN = "/home/agentuser/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const SHOT_DIR = process.env.SHOT_DIR || "/root/.gemini/antigravity-cli/brain/1935ad15-f2c0-49b1-9aca-a4f9b8866a86";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeTempDir(prefix = "agyr-ui-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeLoggedInToken(homeDir, email, tier) {
  const dir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, "antigravity-oauth-token-unified"),
    JSON.stringify({ id_token_email: email, tier_display_name: tier }),
    { mode: 0o600 },
  );
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("CDP connect timeout")), 10000);
      this.ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
      this.ws.addEventListener("error", (e) => { clearTimeout(t); reject(new Error(e.message || "CDP ws error")); }, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
    }
    return res.result?.value;
  }

  async screenshot(filePath) {
    const res = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    fs.writeFileSync(filePath, Buffer.from(res.data, "base64"));
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function launchChrome(userDataDir) {
  const proc = spawn(CHROME_BIN, [
    "--headless=new",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const portFile = path.join(userDataDir, "DevToolsActivePort");
  let debugPort = null;
  let stderr = "";
  proc.stderr.on("data", (c) => { stderr += c.toString("utf8"); });

  for (let i = 0; i < 60; i++) {
    const m = stderr.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      debugPort = Number(m[1]);
      break;
    }
    if (fs.existsSync(portFile)) {
      const first = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
      if (/^\d+$/.test(first)) {
        debugPort = Number(first);
        break;
      }
    }
    await sleep(150);
  }
  if (!debugPort) {
    proc.kill("SIGKILL");
    throw new Error(`Failed to find Chrome debugging port. stderr=${stderr}`);
  }
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const page = targets.find((t) => t.type === "page") || targets[0];
  return { proc, wsUrl: page.webSocketDebuggerUrl };
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const defaultHome = path.join(dir, "home-default");
  const chromeDir = path.join(dir, "chrome-profile");
  fs.mkdirSync(chromeDir, { recursive: true });
  writeLoggedInToken(defaultHome, "utama@rapiuw.example", "Google AI Pro");

  const shimPath = path.join(dir, "agy-ui-shim.mjs");
  fs.writeFileSync(shimPath, `#!/usr/bin/env node
const args = process.argv.slice(2);
const home = process.env.HOME || "";
if (args.includes("--version")) {
  console.log("1.6.4");
  process.exit(0);
}
if (args.includes("models")) {
  console.log("gemini-helium-high\\tGemini Helium (High)");
  console.log("gemini-4-hydrogen-medium\\tGemini Hydrogen (Medium)");
  console.log("gemini-4-hydrogen-low\\tGemini Hydrogen (Low)");
  process.exit(0);
}
if (args.includes("usage")) {
  console.log("Quota:");
  if (home.includes("home-default")) {
    console.log("Gemini Models  Weekly Limit Remaining     91%  2027-01-01 18:08 CST");
    console.log("Gemini Models  Five Hour Limit Remaining  71%  2026-12-25 23:08 CST");
  } else {
    console.log("Gemini Models  Weekly Limit Remaining     46%  2027-01-02 10:00 CST");
    console.log("Gemini Models  Five Hour Limit Remaining  18%  2026-12-25 21:30 CST");
  }
  process.exit(0);
}
if (args.includes("-p")) {
  console.log(JSON.stringify({ event: "result", result: { status: "OK", response: "Halo dari AGY Router!", usage: { input_tokens: 18, output_tokens: 7, total_tokens: 25 } } }));
  process.exit(0);
}
`, { mode: 0o755 });

  // No admin key -> loopback mode (shows warning banner too, great to verify visually)
  const cfg = loadConfig({ dataDir, defaultHome, agyBin: shimPath, env: {} });
  const ctx = createRouterServer(cfg);
  await new Promise((resolve) => ctx.server.listen(0, "127.0.0.1", resolve));
  const port = ctx.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed realistic data via API so every tab renders rich content.
  const acc2 = await (await fetch(`${baseUrl}/api/accounts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label: "Akun Backup Kerja", priority: 50, weight: 5 }),
  })).json();
  writeLoggedInToken(acc2.account.profileDir, "backup@rapiuw.example", "Google AI Pro");

  const k1 = await (await fetch(`${baseUrl}/api/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "R4xAssist HP", rpmLimit: 60, dailyTokenLimit: 500000 }),
  })).json();
  await fetch(`${baseUrl}/api/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "n8n Otomasi", allowedModels: ["gemini-4-hydrogen-low"], rpmLimit: 30 }),
  });

  // Trigger quota refresh and a couple of chat requests so stats/logs/charts populate.
  await fetch(`${baseUrl}/api/quotas/refresh`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  for (let i = 0; i < 4; i++) {
    await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${k1.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: i % 2 === 0 ? "gemini-4-hydrogen-low" : "gemini-helium-high",
        messages: [{ role: "user", content: `Ping ${i}` }],
      }),
    });
  }
  // One error log (non-allowed model won't log to router stats, so trigger bad model via direct engine? Skip or leave 4 clean OK logs).

  let chrome;
  let cdp;
  const shots = [];
  const consoleErrors = [];
  const pageExceptions = [];
  const overflows = [];

  try {
    chrome = await launchChrome(chromeDir);
    cdp = new CdpClient(chrome.wsUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");

    const waitRender = () => sleep(450);

    // Desktop 1280x800
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${baseUrl}/` });
    await sleep(1200);

    const checkOverflow = async (label) => {
      const info = await cdp.eval("({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, hasEmoji: /\\p{Extended_Pictographic}/u.test(document.body.innerText || '') })");
      assert.equal(info.hasEmoji, false, `Emoji found in rendered text on ${label}`);
      if (info.scrollW > info.innerW + 2) overflows.push(`${label}: ${info.scrollW} > ${info.innerW}`);
      return info;
    };

    const shot = async (name, desc) => {
      const fp = path.join(SHOT_DIR, name);
      await cdp.screenshot(fp);
      shots.push({ path: fp, desc });
    };

    // Tab 1: Overview (Light)
    await checkOverflow("desktop-overview");
    await shot("desktop-overview-light.png", "Desktop Ringkasan light theme with KPIs and R4xAssist card");

    // Tab 2: Quota
    await cdp.eval(`document.querySelector('.nav-item[data-tab="quota"]').click()`);
    await waitRender();
    const quotaText = await cdp.eval("document.getElementById('quota-accounts-list').innerText");
    assert.match(quotaText, /91%|71%/);
    await checkOverflow("desktop-quota");
    await shot("desktop-quota-light.png", "Desktop Kuota multi-account bars and countdown");

    // Tab 3: Stats
    await cdp.eval(`document.querySelector('.nav-item[data-tab="stats"]').click()`);
    await waitRender();
    const hasSvgChart = await cdp.eval("Boolean(document.querySelector('#st-chart-wrap svg.chart-svg'))");
    assert.equal(hasSvgChart, true, "Expected inline SVG chart in Statistik");
    await checkOverflow("desktop-stats");
    await shot("desktop-stats-light.png", "Desktop Statistik inline SVG chart and logs table");

    // Tab 4: API Keys & R4xAssist snippet
    await cdp.eval(`document.querySelector('.nav-item[data-tab="keys"]').click()`);
    await waitRender();
    await cdp.eval(`document.querySelector('[data-snippet="r4xassist"]').click()`);
    await sleep(150);
    const snipText = await cdp.eval("document.getElementById('snippet-code').innerText");
    assert.match(snipText, /R4xAssist/i);
    await checkOverflow("desktop-keys");
    await shot("desktop-keys-light.png", "Desktop API Keys table and R4xAssist snippet tab");

    // Test snippet tab switching
    for (const st of ["curlAnthropic", "pythonOpenai", "customClient", "curlOpenai"]) {
      await cdp.eval(`document.querySelector('[data-snippet="${st}"]').click()`);
      await sleep(80);
      const code = await cdp.eval("document.getElementById('snippet-code').innerText");
      assert.ok(code.length > 20, `Snippet ${st} should be non-empty`);
    }

    // Test Create API Key Modal -> One-time reveal
    await cdp.eval(`document.querySelector('[data-action="open-create-key"]').click()`);
    await sleep(300);
    await shot("desktop-create-key-modal.png", "Desktop Create API Key modal with scope options");
    await cdp.eval(`
      document.getElementById('ck-name').value = 'QA Browser Key';
      document.getElementById('form-create-key').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    `);
    await sleep(500);
    const revealed = await cdp.eval("document.getElementById('mrk-secret').innerText");
    assert.match(revealed, /^agyr-/);
    await cdp.eval(`document.querySelector('#modal-reveal-key [data-close-modal="modal-reveal-key"]').click()`);
    await sleep(250);
    const keysTableText = await cdp.eval("document.getElementById('keys-table-wrap').innerText");
    assert.match(keysTableText, /QA Browser Key/);

    // Tab 5: Accounts & Routing + Toggle Charcoal Dark Mode
    await cdp.eval(`document.querySelector('.nav-item[data-tab="accounts"]').click()`);
    await waitRender();
    await cdp.eval(`document.querySelector('.sidebar [data-action="toggle-theme"]').click()`);
    await sleep(250);
    const themeAttr = await cdp.eval("document.documentElement.getAttribute('data-theme')");
    assert.equal(themeAttr, "charcoal");
    await checkOverflow("desktop-accounts-dark");
    await shot("desktop-accounts-dark.png", "Desktop Akun & Routing in Charcoal dark theme");

    // Toggle back to light for mobile overview check
    await cdp.eval(`document.querySelector('.sidebar [data-action="toggle-theme"]').click()`);
    await sleep(150);

    // Mobile 390x844
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.eval(`document.querySelector('.bottom-nav-item[data-tab="overview"]').click()`);
    await waitRender();
    await checkOverflow("mobile-overview");
    await shot("mobile-overview-light.png", "Mobile 390px Ringkasan light theme with bottom nav");

    await cdp.eval(`document.querySelector('.bottom-nav-item[data-tab="keys"]').click()`);
    await waitRender();
    await cdp.eval(`document.querySelector('.mobile-topbar [data-action="toggle-theme"]').click()`);
    await sleep(200);
    await checkOverflow("mobile-keys-dark");
    await shot("mobile-keys-dark.png", "Mobile 390px API Keys in Charcoal dark theme");

    // Collect runtime/console/log errors
    for (const ev of cdp.events) {
      if (ev.method === "Runtime.exceptionThrown") {
        pageExceptions.push(ev.params?.exceptionDetails?.text || JSON.stringify(ev.params));
      } else if (ev.method === "Runtime.consoleAPICalled" && ev.params?.type === "error") {
        consoleErrors.push((ev.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
      } else if (ev.method === "Log.entryAdded" && ev.params?.entry?.level === "error") {
        consoleErrors.push(ev.params.entry.text || "log error");
      }
    }

    console.log(JSON.stringify({
      ok: pageExceptions.length === 0 && consoleErrors.length === 0 && overflows.length === 0,
      pageExceptions,
      consoleErrors,
      overflows,
      shots,
    }, null, 2));

    assert.equal(pageExceptions.length, 0, `Page exceptions: ${pageExceptions.join("; ")}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join("; ")}`);
    assert.equal(overflows.length, 0, `Horizontal overflow: ${overflows.join("; ")}`);
  } finally {
    cdp?.close();
    chrome?.proc?.kill("SIGKILL");
    await new Promise((r) => ctx.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[ui-verify] FAILED:", err);
  process.exit(1);
});
