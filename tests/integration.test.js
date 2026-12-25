import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../src/config.js";
import { createRouterServer } from "../src/server.js";

function makeTempDir(prefix = "agyr-int-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeLoggedInToken(homeDir, email = "qa@example.com", tier = "Pro") {
  const dir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, "antigravity-oauth-token-unified"),
    JSON.stringify({ id_token_email: email, tier_display_name: tier }),
    { mode: 0o600 },
  );
}

function rawHttpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function listenServer(ctx) {
  await new Promise((resolve) => ctx.server.listen(0, "127.0.0.1", resolve));
  const addr = ctx.server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(ctx) {
  await new Promise((resolve) => ctx.server.close(resolve));
}

test("integration (mock AGY_BIN shim): auth, keys, failover, SSE, stats, path traversal, security", async () => {
  const dir = makeTempDir("agyr-mock-");
  const dataDir = path.join(dir, "data");
  const defaultHome = path.join(dir, "default-home");
  writeLoggedInToken(defaultHome, "primary@example.com", "Pro");

  const shimPath = path.join(dir, "agy-shim.mjs");
  fs.writeFileSync(shimPath, `#!/usr/bin/env node
const args = process.argv.slice(2);
const home = process.env.HOME || "";
if (args.includes("--version")) {
  console.log("1.6.4-mock");
  process.exit(0);
}
if (args.includes("models")) {
  console.log("Fetching available models...");
  console.log("gemini-4-hydrogen-low\\tGemini Hydrogen (Low)");
  console.log("gemini-helium-low\\tGemini Helium (Low)");
  process.exit(0);
}
if (args.includes("usage")) {
  console.log("Quota:");
  console.log("Gemini Models  Weekly Limit Remaining     90%  2027-01-01 18:08 CST");
  console.log("Gemini Models  Five Hour Limit Remaining  70%  2026-12-25 23:08 CST");
  process.exit(0);
}
if (args.includes("-p")) {
  // Primary account triggers 429 so we verify full CLI failover pipeline.
  if (home.includes("default-home")) {
    console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "429 RESOURCE_EXHAUSTED quota limit reached" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ event: "step_update", conversation_id: "c1", step_update: { step_type: "agent_response", text_delta: "OK-" } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "SHIM" } }));
  console.log(JSON.stringify({ event: "result", result: { status: "OK", response: "OK-SHIM", conversation_id: "c1", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

  // Also test symlink escape inside a temporary copy of publicDir.
  const pubCopy = path.join(dir, "public");
  fs.cpSync("/opt/agy-router/public", pubCopy, { recursive: true });
  fs.symlinkSync("/opt/agy-router/package.json", path.join(pubCopy, "evil-link.json"));

  const adminKey = "test-admin-secret-123456";
  const cfg = loadConfig({
    dataDir,
    defaultHome,
    agyBin: shimPath,
    adminKey,
    publicDir: pubCopy,
    singleActiveAccount: false,
    env: { AGY_ROUTER_ADMIN_KEY: adminKey },
  });
  const ctx = createRouterServer(cfg);
  const base = await listenServer(ctx);
  const port = ctx.server.address().port;

  try {
    // 1. /health public & minimal
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    const hJson = await h.json();
    assert.equal(hJson.ok, true);
    assert.equal(hJson.service, "agy-router");

    // 2. Admin /api/* requires auth when AGY_ROUTER_ADMIN_KEY is set
    assert.equal((await fetch(`${base}/api/overview`)).status, 401);
    const stUnauth = await (await fetch(`${base}/api/auth/status`)).json();
    assert.equal(stUnauth.authRequired, true);
    assert.equal(stUnauth.authenticated, false);

    // 3. Cross-origin login rejected with 403
    const csrfLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ key: adminKey }),
    });
    assert.equal(csrfLogin.status, 403);

    // 4. Valid cookie login succeeds
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: adminKey }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    assert.match(cookie, /^agyr_admin_sid=/);
    const authHeaders = { Cookie: cookie, "Content-Type": "application/json" };

    // 5. Add a second logged-in account for failover test, set priority strategy
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ label: "Backup SHIM", priority: 90, weight: 10 }),
    })).json();
    assert.equal(accRes.ok, true);
    writeLoggedInToken(accRes.account.profileDir, "backup@example.com", "Pro");
    await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ routingStrategy: "priority", maxFailoverAttempts: 3, cooldownSeconds: 60 }),
    });

    // 6. Create API key scoped to gemini-4-hydrogen-low, RPM 5
    const keyRes = await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "QA Key", allowedModels: ["gemini-4-hydrogen-low"], rpmLimit: 5 }),
    });
    assert.equal(keyRes.status, 201);
    const keyJson = await keyRes.json();
    const apiKey = keyJson.secret;
    assert.ok(apiKey.startsWith("agyr-"));

    // Confirm keys.json on disk is hashed, NOT plaintext!
    const diskKeys = fs.readFileSync(path.join(dataDir, "keys.json"), "utf8");
    assert.equal(diskKeys.includes(apiKey), false);

    // 7. /v1/* rejects missing/invalid/disallowed-model keys
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer agyr-bad" } })).status, 401);

    const modList = await (await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` } })).json();
    assert.equal(modList.object, "list");
    assert.deepEqual(modList.data.map((m) => m.id), ["gemini-4-hydrogen-low"]);

    // /models alias also works
    const modAlias = await fetch(`${base}/models`, { headers: { "x-api-key": apiKey } });
    assert.equal(modAlias.status, 200);

    // Disallowed model -> 403
    const badModel = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-helium-low", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(badModel.status, 403);
    const badModelJson = await badModel.json();
    assert.equal(badModelJson.error.code, "model_not_allowed");
    assert.equal(badModelJson.error.type, "permission_error");

    // 8. OpenAI non-stream through real spawned mock shim -> triggers failover from default to Backup SHIM!
    const oaiJsonRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen-low", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(oaiJsonRes.status, 200);
    assert.equal(oaiJsonRes.headers.get("x-agy-router-failover"), "1");
    assert.equal(oaiJsonRes.headers.get("x-agy-router-account"), accRes.account.id);
    const oaiBody = await oaiJsonRes.json();
    assert.equal(oaiBody.choices[0].message.content, "OK-SHIM");
    assert.equal(oaiBody.usage.total_tokens, 13);

    // 9. OpenAI SSE streaming with include_usage
    const oaiSseRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen-low",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    assert.equal(oaiSseRes.status, 200);
    const oaiSseText = await oaiSseRes.text();
    assert.match(oaiSseText, /"content":"OK-"/);
    assert.match(oaiSseText, /"content":"SHIM"/);
    assert.match(oaiSseText, /"total_tokens":13/);
    assert.match(oaiSseText, /data: \[DONE\]/);

    // 10. Anthropic non-stream & stream
    const antJsonRes = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen-low", max_tokens: 128, messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(antJsonRes.status, 200);
    const antBody = await antJsonRes.json();
    assert.equal(antBody.type, "message");
    assert.equal(antBody.content[0].text, "OK-SHIM");

    const antSseRes = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen-low", max_tokens: 128, stream: true, messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(antSseRes.status, 200);
    const antSseText = await antSseRes.text();
    const evNames = [...antSseText.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]);
    assert.deepEqual(evNames, [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);

    // 11. Disabled key rejected with 403
    await fetch(`${base}/api/keys/${keyJson.key.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` } })).status, 403);

    // 12. Stats, logs, quota refresh, overview, snippets
    const qRef = await (await fetch(`${base}/api/quotas/refresh`, { method: "POST", headers: authHeaders, body: "{}" })).json();
    assert.equal(qRef.ok, true);
    assert.equal(qRef.summary.accountsWithData, 2);

    const stats = await (await fetch(`${base}/api/stats?range=24h`, { headers: authHeaders })).json();
    assert.equal(stats.summary.totalRequests, 4);
    assert.equal(stats.summary.failovers, 1);

    const logs = await (await fetch(`${base}/api/logs?limit=10`, { headers: authHeaders })).json();
    assert.equal(logs.logs.length, 4);

    // 13. Path traversal & symlink escape blocked + security headers
    const p1 = await rawHttpGet(port, "/../package.json");
    assert.equal(p1.status, 403);
    assert.equal(p1.headers["x-content-type-options"], "nosniff");
    assert.equal(p1.headers["x-frame-options"], "DENY");
    assert.equal(p1.headers["referrer-policy"], "no-referrer");

    assert.equal((await rawHttpGet(port, "/%2e%2e/package.json")).status, 403);
    assert.equal((await rawHttpGet(port, "/..%5cpackage.json")).status, 400);
    assert.equal((await rawHttpGet(port, "/index.html%00.js")).status, 400);
    assert.equal((await rawHttpGet(port, "/evil-link.json")).status, 403);

    // 14. Logout revokes session cookie
    await fetch(`${base}/api/auth/logout`, { method: "POST", headers: authHeaders });
    assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })).status, 401);

    // 15. Login brute-force rate limit (5 fails -> 429)
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "wrong-key" }),
      });
      assert.equal(r.status, 401);
    }
    const r6 = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "wrong-key" }),
    });
    assert.equal(r6.status, 429);
  } finally {
    await closeServer(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("integration (loopback vs proxied auth without AGY_ROUTER_ADMIN_KEY)", async () => {
  const dir = makeTempDir("agyr-loop-");
  const cfg = loadConfig({ dataDir: path.join(dir, "data"), env: {} });
  const ctx = createRouterServer(cfg);
  const base = await listenServer(ctx);
  try {
    // Direct loopback works in loopback warning mode.
    const st = await (await fetch(`${base}/api/auth/status`)).json();
    assert.equal(st.authMode, "loopback");
    assert.equal(st.authRequired, false);
    assert.ok(st.warning.length > 0);
    assert.equal((await fetch(`${base}/api/overview`)).status, 200);

    // Non-loopback X-Forwarded-For forces token authentication (401)!
    const proxied = await fetch(`${base}/api/overview`, {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    assert.equal(proxied.status, 401);

    // Auto-generated local token file exists with 0600 permissions.
    const tokStat = fs.statSync(ctx.localTokenPath);
    assert.equal(tokStat.mode & 0o777, 0o600);
    const localTok = fs.readFileSync(ctx.localTokenPath, "utf8").trim();
    const okProxied = await fetch(`${base}/api/overview`, {
      headers: { "X-Forwarded-For": "203.0.113.10", Authorization: `Bearer ${localTok}` },
    });
    assert.equal(okProxied.status, 200);
  } finally {
    await closeServer(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("integration (REAL agy CLI 1.6.4): models, quota refresh, OpenAI & Anthropic inference", { timeout: 180000 }, async () => {
  const dir = makeTempDir("agyr-real-");
  const adminKey = "qa-real-admin-key-987654";
  const cfg = loadConfig({
    dataDir: path.join(dir, "data"),
    adminKey,
    env: { AGY_ROUTER_ADMIN_KEY: adminKey },
  });
  const ctx = createRouterServer(cfg);
  const base = await listenServer(ctx);
  const authHeaders = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };

  try {
    // Create key
    const created = await (await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Real CLI QA" }),
    })).json();
    const apiKey = created.secret;

    // 1. Real agy usage via /api/quotas/refresh
    const quota = await (await fetch(`${base}/api/quotas/refresh`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    })).json();
    console.log("[REAL QUOTA]", JSON.stringify(quota.summary), "buckets:", quota.accounts[0]?.buckets?.length, "err:", quota.accounts[0]?.error);
    assert.equal(quota.ok, true);
    assert.equal(quota.accounts[0].ok, true);
    assert.ok(quota.accounts[0].buckets.length >= 1);

    // 2. Real agy models via /v1/models
    const models = await (await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })).json();
    console.log("[REAL MODELS]", models.data?.map((m) => m.id));
    assert.equal(models.object, "list");
    assert.ok(models.data.length >= 1);
    const model = models.data.find((m) => m.id === "gemini-4-hydrogen-low")?.id || models.data[0].id;

    // 3. Real OpenAI non-stream
    const oai = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with only the word: OK" }] }),
    });
    const oaiBody = await oai.json();
    console.log("[REAL OAI JSON]", oai.status, JSON.stringify(oaiBody));
    assert.equal(oai.status, 200);
    assert.equal(oaiBody.object, "chat.completion");
    assert.ok(oaiBody.choices[0].message.content.length > 0);

    // 4. Real OpenAI SSE stream
    const oaiSse = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "Reply with only the word: HI" }],
      }),
    });
    const oaiSseText = await oaiSse.text();
    console.log("[REAL OAI SSE]", oaiSse.status, oaiSseText.slice(0, 400));
    assert.equal(oaiSse.status, 200);
    assert.match(oaiSseText, /chat\.completion\.chunk/);
    assert.match(oaiSseText, /data: \[DONE\]/);

    // 5. Real Anthropic non-stream & stream
    const ant = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content: "Reply with only the word: YES" }] }),
    });
    const antBody = await ant.json();
    console.log("[REAL ANT JSON]", ant.status, JSON.stringify(antBody));
    assert.equal(ant.status, 200);
    assert.equal(antBody.type, "message");
    assert.ok(antBody.content[0].text.length > 0);

    const antSse = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 64, stream: true, messages: [{ role: "user", content: "Reply with only the word: GO" }] }),
    });
    const antSseText = await antSse.text();
    const antEvents = [...antSseText.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]);
    console.log("[REAL ANT SSE]", antSse.status, antEvents);
    assert.equal(antSse.status, 200);
    assert.equal(antEvents[0], "message_start");
    assert.equal(antEvents.at(-1), "message_stop");

    // 6. Stats & request logs reflect all 4 real calls
    const stats = await (await fetch(`${base}/api/stats?range=24h`, { headers: authHeaders })).json();
    const logs = await (await fetch(`${base}/api/logs?limit=10`, { headers: authHeaders })).json();
    console.log("[REAL STATS]", JSON.stringify(stats.summary), "logs:", logs.logs.length);
    assert.equal(stats.summary.totalRequests, 4);
    assert.equal(stats.summary.successRequests, 4);
    assert.equal(logs.logs.length, 4);
  } finally {
    await closeServer(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
