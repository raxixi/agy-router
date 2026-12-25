import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import test from "node:test";

import { loadConfig, normalizeSettings } from "../src/config.js";
import { atomicWriteFile, createStore, readJsonSafe } from "../src/store.js";
import {
  buildChildEnv,
  classifyError,
  flattenMessages,
  normalizeUsage,
  runAgyPrint,
  sanitizeModelId,
  stripNoise,
} from "../src/agy-runner.js";
import { createAccountManager } from "../src/accounts.js";
import { createQuotaManager, detectSubscriptionTier, parseQuotaOutput, parseResetTimestamp } from "../src/quota.js";
import { createKeyManager, hashApiKey } from "../src/keys.js";
import { createStatsManager } from "../src/stats.js";
import {
  createRouterEngine,
  parseModelsOutput,
  selectAccountsByStrategy,
} from "../src/router-engine.js";
import {
  extractOpenAiContent,
  handleOpenAiChatCompletions,
  handleOpenAiListModels,
  normalizeOpenAiMessages,
} from "../src/openai.js";
import {
  extractAnthropicSystem,
  handleAnthropicMessages,
  normalizeAnthropicMessages,
} from "../src/anthropic.js";

function makeTempDir(prefix = "agyr-unit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.method = "POST";
  return req;
}

function makeMockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  const chunks = [];
  res.writeHead = (status, hdrs = {}) => {
    res.statusCode = status;
    res.headers = { ...res.headers, ...hdrs };
    res.headersSent = true;
    return res;
  };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.flushHeaders = () => {};
  res.write = (chunk) => {
    chunks.push(Buffer.from(String(chunk)));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)));
    res.writableEnded = true;
    res.emit("finish");
    res.emit("close");
    return res;
  };
  res.body = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

function writeLoggedInToken(homeDir, email = "test@example.com", tier = "Pro") {
  const dir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, "antigravity-oauth-token-unified"),
    JSON.stringify({ id_token_email: email, tier_display_name: tier }),
    { mode: 0o600 },
  );
}

test("config: loadConfig defaults and normalizeSettings clamping", () => {
  const cfg = loadConfig({ env: {} });
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 8094);
  assert.equal(cfg.agyBin, "/usr/local/bin/agy");

  const norm = normalizeSettings({
    routingStrategy: "bogus-strategy",
    quotaThresholdPct: 500,
    cooldownSeconds: 1,
    maxFailoverAttempts: 0,
    requestTimeoutMs: 100,
    maxConcurrentPerAccount: 99,
    defaultModel: "--evil-flag",
    publicBaseUrl: "javascript:alert(1)",
  }, cfg);

  assert.equal(norm.routingStrategy, "highest-quota");
  assert.equal(norm.quotaThresholdPct, 99);
  assert.equal(norm.cooldownSeconds, 5);
  assert.equal(norm.maxFailoverAttempts, 1);
  assert.equal(norm.requestTimeoutMs, 5000);
  assert.equal(norm.maxConcurrentPerAccount, 20);
  assert.equal(norm.defaultModel, "gemini-4-hydrogen-medium");
  assert.equal(norm.publicBaseUrl, "");
});

test("store: atomic write with 0600 permissions and corrupt JSON recovery", () => {
  const dir = makeTempDir();
  try {
    const store = createStore(dir);
    store.writeKeys({ keys: [{ id: "k1" }] });
    const keysPath = store.filePath("keys.json");
    const mode = fs.statSync(keysPath).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.deepEqual(store.readKeys(), { keys: [{ id: "k1" }] });

    // Corrupt file gets backed up once and fallback returned.
    fs.writeFileSync(keysPath, "{corrupt json");
    const recovered = readJsonSafe(keysPath, { keys: [] }, { backupCorrupt: true });
    assert.deepEqual(recovered, { keys: [] });
    const backups = fs.readdirSync(dir).filter((f) => f.includes(".corrupt."));
    assert.equal(backups.length, 1);

    // atomicWriteFile leaves no tmp files behind.
    atomicWriteFile(path.join(dir, "x.txt"), "hello", 0o600);
    const tmps = fs.readdirSync(dir).filter((f) => f.includes(".tmp."));
    assert.equal(tmps.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agy-runner: sanitization, env isolation, flattening, classification, mock spawn", async () => {
  assert.equal(stripNoise("\x1b[32m⠋ Fetching...\nERROR: logging before google.Init: foo\nOK\x1b[0m"), "OK");
  assert.equal(sanitizeModelId("agy-router/gemini-4-hydrogen-low"), "gemini-4-hydrogen-low");
  assert.throws(() => sanitizeModelId("--dangerously-skip-permissions"), /Invalid model identifier/);
  assert.throws(() => sanitizeModelId("model;rm -rf /"), /Invalid model identifier/);

  const childEnv = buildChildEnv(
    { homeDir: "/tmp/prof1", isolated: true },
    { PATH: "/usr/bin", AGY_ROUTER_ADMIN_KEY: "super-secret", ANTIGRAVITY_SOURCE_METADATA: "x" },
  );
  assert.equal(childEnv.AGY_ROUTER_ADMIN_KEY, undefined);
  assert.equal(childEnv.ANTIGRAVITY_SOURCE_METADATA, undefined);
  assert.equal(childEnv.HOME, "/tmp/prof1");
  assert.equal(childEnv.XDG_CONFIG_HOME, "/tmp/prof1/.config");

  const flat = flattenMessages({
    system: "Be concise.",
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: [{ type: "text", text: "Ping" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
    ],
    stop: ["END"],
  });
  assert.match(flat, /Be concise\./);
  assert.match(flat, /Assistant:\nHello/);
  assert.match(flat, /Ping/);
  assert.match(flat, /Image attachment omitted/);
  assert.match(flat, /"END"/);

  assert.equal(classifyError("RESOURCE_EXHAUSTED 429 quota").isQuota, true);
  assert.equal(classifyError("Please sign in with agy login").isAuth, true);
  assert.equal(classifyError("Request timed out after 5s").status, 504);
  assert.equal(classifyError("unknown model xyz").retryable, false);

  const u = normalizeUsage(null, "abcd1234", "efgh");
  assert.equal(u.estimated, true);
  assert.equal(u.total_tokens, u.input_tokens + u.output_tokens);

  // Test runAgyPrint against a mock node executable script.
  const dir = makeTempDir();
  try {
    const shim = path.join(dir, "mock-agy.sh");
    fs.writeFileSync(shim, `#!/usr/bin/env bash
echo '{"event":"step_update","conversation_id":"conv-1","step_update":{"step_type":"agent_response","text_delta":"Hel"}}'
echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"lo!"}}'
echo '{"event":"result","result":{"status":"OK","response":"Hello!","conversation_id":"conv-1","usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}'
`, { mode: 0o755 });

    const deltas = [];
    const res = await runAgyPrint({
      agyBin: shim,
      model: "gemini-4-hydrogen-low",
      prompt: "say hi",
      env: { homeDir: dir, isolated: true },
      timeoutMs: 5000,
      onEvent: (ev) => { if (ev.type === "delta") deltas.push(ev.text); },
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, "Hello!");
    assert.deepEqual(deltas, ["Hel", "lo!"]);
    assert.equal(res.usage.input_tokens, 12);
    assert.equal(res.usage.output_tokens, 3);
    assert.equal(res.usage.estimated, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("accounts: auto-registers default, creates isolated profile, blocks deleting default", () => {
  const dir = makeTempDir();
  const fakeHome = path.join(dir, "root-home");
  fs.mkdirSync(fakeHome, { recursive: true });
  try {
    const cfg = loadConfig({ dataDir: path.join(dir, "data"), defaultHome: fakeHome, agyBin: "/usr/local/bin/agy" });
    const store = createStore(cfg.dataDir);
    const accounts = createAccountManager(cfg, store);

    assert.equal(cfg.singleActiveAccount, true);
    const list0 = accounts.listAccounts();
    assert.equal(list0.length, 1);
    assert.equal(list0[0].id, "default");
    assert.equal(list0[0].isDefault, true);
    assert.equal(list0[0].loggedIn, false);
    assert.equal(list0[0].enabled, true);

    assert.throws(() => accounts.deleteAccount("default"), (err) => err.status === 400 && err.code === "cannot_delete_default");

    const { account, loginCommand, disabledIds } = accounts.createAccount({ label: "Akun's Backup", priority: 80, weight: 5 });
    assert.equal(account.isDefault, false);
    assert.equal(account.isolated, true);
    assert.equal(account.enabled, true);
    assert.deepEqual(disabledIds, ["default"]);
    assert.equal(accounts.getAccount("default").enabled, false);

    // Turning default back ON automatically turns off account.id
    const switched = accounts.updateAccount("default", { enabled: true });
    assert.equal(switched.enabled, true);
    assert.deepEqual(switched.disabledIds, [account.id]);
    assert.equal(accounts.getAccount(account.id).enabled, false);

    // Direct disk tamper with multiple enabled gets sanitized to 1 active on load
    const rawOnDisk = store.readAccounts();
    rawOnDisk.accounts.forEach((a) => { a.enabled = true; });
    store.writeAccounts(rawOnDisk);
    assert.equal(accounts.listAccounts().filter((a) => a.enabled).length, 1);
    assert.equal(fs.statSync(account.profileDir).mode & 0o777, 0o700);
    assert.match(loginCommand, /^HOME='/);
    assert.match(loginCommand, /XDG_CONFIG_HOME=/);
    assert.match(loginCommand, /login$/);

    // Raw OAuth tokens never leak from account listing.
    writeLoggedInToken(account.profileDir, "backup@example.com", "Ultra");
    const refreshed = accounts.getAccount(account.id);
    assert.equal(refreshed.loggedIn, true);
    assert.equal(refreshed.email, "backup@example.com");
    assert.equal(refreshed.tier, "Ultra");

    accounts.markError(account.id, "429 limit", { isCooldown: true, cooldownSeconds: 60 });
    assert.equal(accounts.isCoolingDown(account.id), true);
    accounts.clearCooldown(account.id);
    assert.equal(accounts.isCoolingDown(account.id), false);

    assert.equal(accounts.deleteAccount(account.id), true);
    assert.equal(fs.existsSync(account.profileDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quota: parseResetTimestamp, parseQuotaOutput, and quota manager cache", async () => {
  const iso = parseResetTimestamp("2026-12-25T15:00:00Z", Date.parse("2026-12-25T14:00:00Z"));
  assert.equal(iso.resetAt, "2026-12-25T15:00:00.000Z");
  assert.equal(iso.resetInSec, 3600);

  const sample = `
⠋ Fetching usage...
Quota:
Gemini Models  Weekly Limit Remaining     91%  2027-01-01 18:08 CST
Gemini Models  Five Hour Limit Remaining  42%  2026-12-25 23:08 CST
`;
  const parsed = parseQuotaOutput(sample, Date.parse("2026-12-25T10:00:00Z"));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.buckets.length, 2);
  assert.equal(parsed.avgPercent, 67);
  assert.equal(parsed.minPercent, 42);
  assert.equal(parsed.buckets[0].percent, 91);
  assert.equal(parsed.buckets[1].remainingPct, 42);
  // Regression check: host CST is Asia/Shanghai (+08:00), NOT US Central (-06:00).
  assert.equal(parsed.buckets[1].resetAt, "2026-12-25T15:08:00.000Z");
  assert.equal(parsed.buckets[1].resetInSec, 18480);

  const authErr = parseQuotaOutput("Please sign in using agy login");
  assert.equal(authErr.ok, false);
  assert.equal(authErr.authRequired, true);

  const empty = parseQuotaOutput("");
  assert.equal(empty.ok, false);

  const dir = makeTempDir();
  const fakeHome = path.join(dir, "home");
  writeLoggedInToken(fakeHome);
  try {
    const cfg = loadConfig({ dataDir: path.join(dir, "data"), defaultHome: fakeHome });
    const store = createStore(cfg.dataDir);
    const accounts = createAccountManager(cfg, store);
    const disabledAcc = accounts.createAccount({ label: "Disabled Backup", enabled: false }).account;
    writeLoggedInToken(disabledAcc.profileDir, "disabled@example.com", "Antigravity Starter Quota");

    let calls = 0;
    const quota = createQuotaManager(cfg, accounts, {
      store,
      execFn: async () => {
        calls += 1;
        return { ok: true, stdout: sample, stderr: "", error: "" };
      },
      getTtlMs: () => 60000,
    });

    // cacheOnly never invokes CLI
    const qCacheEmpty = await quota.getQuotas({ cacheOnly: true });
    assert.equal(calls, 0);
    assert.equal(qCacheEmpty.summary.enabledAccounts, 1);
    assert.equal(qCacheEmpty.summary.disabledAccounts, 1);
    assert.equal(qCacheEmpty.accounts.find((a) => a.accountId === "default").unchecked, true);

    // Bulk fetch refreshes ONLY enabled account; disabled is skipped!
    const q1 = await quota.getQuotas({ force: false });
    const q2 = await quota.getQuotas({ force: false });
    assert.equal(calls, 1);
    assert.equal(q1.skippedDisabled, 1);
    assert.equal(q1.summary.warnCount, 1);
    assert.equal(q2.summary.avgPercent, 67);
    await quota.getQuotas({ force: true });
    assert.equal(calls, 2);

    // Single-account refresh for disabled account is also skipped unless includeDisabled=true
    const qSkipOne = await quota.getQuotas({ force: true, accountId: disabledAcc.id });
    assert.equal(calls, 2);
    assert.equal(qSkipOne.skippedDisabled, 1);

    // Disk persistence survives a fresh quota manager instance
    const quotaReloaded = createQuotaManager(cfg, accounts, {
      store,
      execFn: async () => {
        calls += 1;
        return { ok: true, stdout: sample, stderr: "", error: "" };
      },
      getTtlMs: () => 60000,
    });
    const qFromDisk = await quotaReloaded.getQuotas({ cacheOnly: true });
    assert.equal(calls, 2);
    assert.equal(qFromDisk.summary.avgPercent, 67);

    // Subscription detection hierarchy
    assert.equal(
      detectSubscriptionTier({
        buckets: [{ window: "Weekly Limit Remaining" }, { window: "Five Hour Limit Remaining" }],
      }).tier,
      "Pro / Berbayar (5j + Mingguan)",
    );
    assert.equal(
      detectSubscriptionTier({
        buckets: [{ window: "Weekly Limit Remaining" }],
      }).tier,
      "Starter / Gratis (Mingguan)",
    );
    assert.equal(
      detectSubscriptionTier({
        accountTier: "Google AI Pro · Trial",
        accountTierSource: "vault",
        buckets: [{ window: "Weekly Limit Remaining" }, { window: "Five Hour Limit Remaining" }],
      }).tier,
      "Google AI Pro · Trial",
    );
    assert.equal(
      detectSubscriptionTier({ authMethod: "business", buckets: [] }).tier,
      "Business / Enterprise",
    );
    assert.equal(
      detectSubscriptionTier({
        accountTier: "Google AI Ultra",
        accountTierSource: "manual",
        tokenTier: "Antigravity Starter Quota",
      }).tier,
      "Google AI Ultra",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keys: hashing at rest, CRUD, model restrictions, RPM & daily token limits", () => {
  const dir = makeTempDir();
  try {
    const store = createStore(dir);
    const keys = createKeyManager(store);

    const created = keys.createKey({
      name: "Test Client",
      allowedModels: ["gemini-4-hydrogen-*", "gemini-helium-low"],
      allowedAccountIds: ["default"],
      rpmLimit: 2,
      dailyTokenLimit: 100,
    });
    assert.ok(created.secret.startsWith("agyr-"));
    assert.equal(created.key.hash, undefined);

    // Ensure plaintext secret is NEVER persisted on disk.
    const rawDisk = fs.readFileSync(store.filePath("keys.json"), "utf8");
    assert.equal(rawDisk.includes(created.secret), false);
    assert.equal(rawDisk.includes(hashApiKey(created.secret)), true);

    assert.equal(keys.verifyKey("agyr-wrong", "gemini-4-hydrogen-low").status, 401);
    assert.equal(keys.verifyKey("agyr-wrong", "gemini-4-hydrogen-low").type, "authentication_error");
    assert.equal(keys.verifyKey(created.secret, "claude-opus-9").status, 403);
    assert.equal(keys.verifyKey(created.secret, "claude-opus-9").type, "permission_error");
    assert.equal(keys.verifyKey(created.secret, "gemini-4-hydrogen-low", { consumeRateLimit: true }).ok, true);
    assert.equal(keys.verifyKey(created.secret, "gemini-helium-low", { consumeRateLimit: true }).ok, true);
    const rl = keys.verifyKey(created.secret, "gemini-4-hydrogen-low", { consumeRateLimit: true });
    assert.equal(rl.ok, false);
    assert.equal(rl.status, 429);
    assert.equal(rl.type, "rate_limit_error");
    assert.ok(rl.retryAfterSec >= 1);

    // Read-only verify for /v1/models bypasses RPM.
    assert.equal(keys.verifyKey(created.secret, "", { consumeRateLimit: false, checkDailyLimit: false }).ok, true);

    // Daily token limit enforcement.
    keys.recordKeyUsage(created.key.id, { ok: true, inputTokens: 60, outputTokens: 50, totalTokens: 110 });
    const daily = keys.verifyKey(created.secret, "gemini-4-hydrogen-low", { consumeRateLimit: false, checkDailyLimit: true });
    assert.equal(daily.ok, false);
    assert.equal(daily.status, 429);
    assert.equal(daily.type, "rate_limit_error");
    assert.equal(daily.code, "daily_token_limit_exceeded");

    // Disabled key returns 403.
    keys.updateKey(created.key.id, { enabled: false });
    const dis = keys.verifyKey(created.secret, "gemini-4-hydrogen-low", { consumeRateLimit: false, checkDailyLimit: false });
    assert.equal(dis.ok, false);
    assert.equal(dis.status, 403);
    assert.equal(dis.type, "permission_error");
    assert.equal(dis.code, "key_disabled");

    assert.equal(keys.deleteKey(created.key.id), true);
    assert.equal(keys.listKeys().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stats: aggregation, p95 latency, range filtering, logs filter, reset", () => {
  const dir = makeTempDir();
  try {
    const stats = createStatsManager(createStore(dir));
    const now = Date.now();
    stats.recordRequest({
      ts: now - 3600_000,
      model: "gemini-4-hydrogen-low",
      accountId: "default",
      accountLabel: "Default",
      keyId: "k1",
      keyName: "Key 1",
      keyPrefix: "agyr-aaaa",
      ok: true,
      status: 200,
      latencyMs: 100,
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
    });
    stats.recordRequest({
      ts: now - 1000,
      model: "gemini-helium-high",
      accountId: "acc-2",
      accountLabel: "Backup",
      keyId: "k1",
      keyName: "Key 1",
      keyPrefix: "agyr-aaaa",
      ok: false,
      status: 429,
      failover: true,
      attempts: 2,
      latencyMs: 500,
      inputTokens: 5,
      outputTokens: 0,
      totalTokens: 5,
      error: "rate limit",
    });

    const s24 = stats.getStats("24h");
    assert.equal(s24.summary.totalRequests, 2);
    assert.equal(s24.summary.successRequests, 1);
    assert.equal(s24.summary.errorRequests, 1);
    assert.equal(s24.summary.failovers, 1);
    assert.equal(s24.summary.totalTokens, 35);
    assert.equal(s24.summary.avgLatencyMs, 300);
    assert.equal(s24.summary.p95LatencyMs, 500);
    assert.equal(s24.byModel.length, 2);
    assert.equal(s24.byAccount.length, 2);
    assert.equal(s24.byKey.length, 1);

    const errLogs = stats.getLogs({ status: "error" });
    assert.equal(errLogs.logs.length, 1);
    assert.equal(errLogs.logs[0].accountId, "acc-2");

    stats.resetStats();
    assert.equal(stats.getStats("all").summary.totalRequests, 0);
    assert.equal(stats.getLogs({}).logs.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("router-engine: all 4 strategies + failover + cooldown + model parsing", async () => {
  const models = parseModelsOutput("Fetching...\ngemini-helium-high\tGemini Helium (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n");
  assert.equal(models.length, 2);
  assert.equal(models[0].id, "gemini-helium-high");

  const sampleAccounts = [
    { id: "a", priority: 10, weight: 1, activeRequests: 1, totalRequests: 20, lastUsedAt: "2026-12-25T01:00:00Z" },
    { id: "b", priority: 50, weight: 1, activeRequests: 0, totalRequests: 5, lastUsedAt: "2026-12-25T02:00:00Z" },
    { id: "c", priority: 30, weight: 1, activeRequests: 0, totalRequests: 2, lastUsedAt: "2026-12-25T03:00:00Z" },
  ];
  const qMap = { a: { ok: true, minPercent: 90 }, b: { ok: true, minPercent: 25 }, c: { ok: true, minPercent: 60 } };
  assert.deepEqual(selectAccountsByStrategy(sampleAccounts, "highest-quota", { getQuota: (id) => qMap[id] }).map((x) => x.id), ["a", "c", "b"]);
  assert.deepEqual(selectAccountsByStrategy(sampleAccounts, "priority").map((x) => x.id), ["b", "c", "a"]);
  assert.deepEqual(selectAccountsByStrategy(sampleAccounts, "round-robin", { rrCursor: 1 }).map((x) => x.id), ["b", "c", "a"]);
  assert.deepEqual(selectAccountsByStrategy(sampleAccounts, "least-used").map((x) => x.id), ["c", "b", "a"]);

  const dir = makeTempDir();
  const homeA = path.join(dir, "home-a");
  writeLoggedInToken(homeA, "a@example.com");
  try {
    const cfg = loadConfig({ dataDir: path.join(dir, "data"), defaultHome: homeA, singleActiveAccount: false });
    const store = createStore(cfg.dataDir);
    const accounts = createAccountManager(cfg, store);
    const second = accounts.createAccount({ label: "Second", priority: 90 }).account;
    writeLoggedInToken(second.profileDir, "b@example.com");

    const seenHomes = [];
    const engine = createRouterEngine({
      config: cfg,
      store,
      accounts,
      runner: {
        execAgyCommand: async () => ({ ok: true, stdout: "gemini-4-hydrogen-low\tGemini Hydrogen (Low)\n", stderr: "", error: "" }),
        runAgyPrint: async ({ env, onEvent }) => {
          seenHomes.push(env.homeDir);
          if (env.homeDir === homeA) {
            return {
              ok: false,
              text: "",
              error: "429 RESOURCE_EXHAUSTED quota",
              errorInfo: classifyError("429 RESOURCE_EXHAUSTED quota"),
            };
          }
          onEvent?.({ type: "delta", text: "from-backup" });
          return {
            ok: true,
            text: "from-backup",
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, estimated: false },
          };
        },
      },
    });
    engine.updateSettings({ routingStrategy: "priority", cooldownSeconds: 60, maxFailoverAttempts: 3 });
    // Default account has priority 100 > second (90), so default runs first, hits 429, fails over to second!
    const done = await engine.complete({ protocol: "openai", model: "gemini-4-hydrogen-low", messages: [{ role: "user", content: "hi" }] });
    assert.equal(done.ok, true);
    assert.equal(done.text, "from-backup");
    assert.equal(done.accountId, second.id);
    assert.equal(done.failover, true);
    assert.equal(done.attempts, 2);
    assert.equal(accounts.isCoolingDown("default"), true);
    assert.equal(seenHomes.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openai & anthropic adapters: message normalization, JSON and SSE formatting", async () => {
  assert.equal(extractOpenAiContent([{ type: "text", text: "Hi" }, { type: "image_url", image_url: "https://example.com/a.png" }]), "Hi\n[image: https://example.com/a.png]");
  const normOai = normalizeOpenAiMessages([
    { role: "system", content: "sys" },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "sum", arguments: "{\"a\":1}" } }] },
    { role: "tool", name: "sum", content: "1" },
  ]);
  assert.equal(normOai.ok, true);
  assert.equal(normOai.systemPrompt, "sys");
  assert.equal(normOai.messages.length, 2);

  // /v1/models filter
  const mRes = makeMockRes();
  await handleOpenAiListModels(makeMockReq(), mRes, {
    listModels: async () => ({ models: [{ id: "m1", label: "Model 1" }, { id: "m2", label: "Model 2" }] }),
    keyInfo: { allowedModels: ["m2"] },
  });
  const mJson = JSON.parse(mRes.body());
  assert.equal(mJson.object, "list");
  assert.deepEqual(mJson.data.map((x) => x.id), ["m2"]);

  // OpenAI SSE with include_usage
  const oSseRes = makeMockRes();
  await handleOpenAiChatCompletions(makeMockReq(), oSseRes, {
    body: {
      model: "gemini-4-hydrogen-low",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
    },
    requestId: "req_test1",
    keyInfo: { id: "k1" },
    runInference: async ({ onMeta, onDelta }) => {
      onMeta({ model: "gemini-4-hydrogen-low", accountId: "default", failover: false });
      onDelta("Hel");
      onDelta("lo");
      return { text: "Hello", model: "gemini-4-hydrogen-low", accountId: "default", failover: false, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } };
    },
  });
  assert.equal(oSseRes.statusCode, 200);
  assert.match(oSseRes.headers["Content-Type"], /text\/event-stream/);
  const oRaw = oSseRes.body();
  assert.match(oRaw, /"object":"chat\.completion\.chunk"/);
  assert.match(oRaw, /"role":"assistant"/);
  assert.match(oRaw, /"content":"Hel"/);
  assert.match(oRaw, /"total_tokens":5/);
  assert.match(oRaw, /data: \[DONE\]\n\n$/);

  // Anthropic system + SSE exact event sequence
  assert.equal(extractAnthropicSystem([{ type: "text", text: "A" }, { type: "text", text: "B" }]), "A\n\nB");
  const normAnt = normalizeAnthropicMessages({ system: "sys", messages: [{ role: "user", content: [{ type: "text", text: "yo" }] }] });
  assert.equal(normAnt.ok, true);

  const aSseRes = makeMockRes();
  await handleAnthropicMessages(makeMockReq({ "anthropic-version": "2023-06-01" }), aSseRes, {
    body: { model: "gemini-4-hydrogen-low", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] },
    requestId: "req_ant1",
    keyInfo: { id: "k1" },
    runInference: async ({ onMeta, onDelta }) => {
      onMeta({ model: "gemini-4-hydrogen-low", accountId: "default", failover: true });
      onDelta("Halo");
      return { text: "Halo", model: "gemini-4-hydrogen-low", accountId: "default", failover: true, finishReason: "stop", usage: { inputTokens: 4, outputTokens: 1 } };
    },
  });
  const aEvents = [...aSseRes.body().matchAll(/^event: (\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(aEvents, [
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
  ]);
  assert.equal(aSseRes.headers["x-agy-router-failover"], "1");
});
