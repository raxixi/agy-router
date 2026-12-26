import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

// Deny all local tools for stateless API inference so untrusted prompts cannot
// hang on permission prompts, mutate host files, run shell commands, or read local secrets.
export const DENY_ALL_TOOLS = Object.freeze([
  "ask_custom_permission", "ask_custom_permission(*)",
  "ask_permission", "ask_permission(*)",
  "ask_question", "ask_question(*)",
  "browser_click_element", "browser_click_element(*)",
  "browser_drag_pixel_to_pixel", "browser_drag_pixel_to_pixel(*)",
  "browser_get_dom", "browser_get_dom(*)",
  "browser_get_network_request", "browser_get_network_request(*)",
  "browser_input", "browser_input(*)",
  "browser_list_network_requests", "browser_list_network_requests(*)",
  "browser_mouse_down", "browser_mouse_down(*)",
  "browser_mouse_up", "browser_mouse_up(*)",
  "browser_move_mouse", "browser_move_mouse(*)",
  "browser_press_key", "browser_press_key(*)",
  "browser_refresh_page", "browser_refresh_page(*)",
  "browser_resize_window", "browser_resize_window(*)",
  "browser_scroll", "browser_scroll(*)",
  "browser_scroll_dom", "browser_scroll_dom(*)",
  "browser_select_option", "browser_select_option(*)",
  "browser_subagent", "browser_subagent(*)",
  "call_mcp_tool", "call_mcp_tool(*)",
  "capture_browser_console_logs", "capture_browser_console_logs(*)",
  "capture_browser_screenshot", "capture_browser_screenshot(*)",
  "click_browser_pixel", "click_browser_pixel(*)",
  "command", "command(*)",
  "command_status", "command_status(*)",
  "define_subagent", "define_subagent(*)",
  "delete_knowledge", "delete_knowledge(*)",
  "edit_file", "edit_file(*)",
  "execute_browser_javascript", "execute_browser_javascript(*)",
  "find_by_name", "find_by_name(*)",
  "generate_image", "generate_image(*)",
  "grep_search", "grep_search(*)",
  "invoke_subagent", "invoke_subagent(*)",
  "list_browser_pages", "list_browser_pages(*)",
  "list_dir", "list_dir(*)",
  "list_permissions", "list_permissions(*)",
  "list_plugin_accounts", "list_plugin_accounts(*)",
  "list_resources", "list_resources(*)",
  "manage_inbox", "manage_inbox(*)",
  "manage_subagents", "manage_subagents(*)",
  "manage_task", "manage_task(*)",
  "multi_replace_file_content", "multi_replace_file_content(*)",
  "notebook_edit", "notebook_edit(*)",
  "notebook_execution", "notebook_execution(*)",
  "open_browser_url", "open_browser_url(*)",
  "read_browser_page", "read_browser_page(*)",
  "read_resource", "read_resource(*)",
  "read_url_content", "read_url_content(*)",
  "replace_file_content", "replace_file_content(*)",
  "run_command", "run_command(*)",
  "run_workflow", "run_workflow(*)",
  "schedule", "schedule(*)",
  "search_marketplace", "search_marketplace(*)",
  "sed_file", "sed_file(*)",
  "send_command_input", "send_command_input(*)",
  "send_message", "send_message(*)",
  "wait", "wait(*)",
  "wait_5_seconds", "wait_5_seconds(*)",
  "write_file", "write_file(*)",
  "write_to_file", "write_to_file(*)",
]);

export function buildEffectiveDenyTools(env = process.env) {
  const allowImageGen = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_IMAGE_GEN || "").trim().toLowerCase());
  const allowSubagents = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_SUBAGENTS || "").trim().toLowerCase());
  const allowHostTools = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_HOST_TOOLS || "").trim().toLowerCase());
  const allow = new Set();
  if (allowImageGen) {
    allow.add("generate_image");
    allow.add("generate_image(*)");
  }
  if (allowSubagents) {
    allow.add("invoke_subagent");
    allow.add("invoke_subagent(*)");
    allow.add("manage_subagents");
    allow.add("manage_subagents(*)");
    allow.add("send_message");
    allow.add("send_message(*)");
  }
  if (allowHostTools) {
    for (const name of [
      "run_command",
      "command",
      "command_status",
      "send_command_input",
      "edit_file",
      "replace_file_content",
      "multi_replace_file_content",
      "sed_file",
      "write_file",
      "write_to_file",
    ]) {
      allow.add(name);
      allow.add(`${name}(*)`);
    }
  }
  if (allow.size === 0) return DENY_ALL_TOOLS;
  return DENY_ALL_TOOLS.filter((t) => !allow.has(t));
}

export function buildDenyToolsSettingsJson(env = process.env) {
  const deny = buildEffectiveDenyTools(env);
  const allow = ["read_file", "read_file(*)", "view_file", "view_file(*)", "search_web", "search_web(*)"];
  const allowImageGen = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_IMAGE_GEN || "").trim().toLowerCase());
  const allowSubagents = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_SUBAGENTS || "").trim().toLowerCase());
  const allowHostTools = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_HOST_TOOLS || "").trim().toLowerCase());
  if (allowImageGen) allow.push("generate_image", "generate_image(*)");
  if (allowSubagents) allow.push("invoke_subagent", "invoke_subagent(*)", "manage_subagents", "manage_subagents(*)", "send_message", "send_message(*)");
  if (allowHostTools) {
    for (const name of ["run_command", "command", "command_status", "send_command_input", "edit_file", "replace_file_content", "multi_replace_file_content", "sed_file", "write_file", "write_to_file"]) {
      allow.push(name, `${name}(*)`);
    }
  }
  return JSON.stringify({
    permissions: {
      allow,
      deny,
    },
  });
}

export const DENY_ALL_TOOLS_SETTINGS_JSON = JSON.stringify({
  permissions: {
    deny: DENY_ALL_TOOLS,
  },
});

export function stripNoise(text) {
  const cleaned = String(text || "")
    .replace(ANSI_RE, "")
    .replace(/\r/g, "\n");
  return cleaned
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (t.startsWith("ERROR: logging before google.Init:")) return false;
      if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:Fetching|Loading|Checking)/i.test(t)) return false;
      return true;
    })
    .join("\n")
    .trim();
}

export function buildChildEnv(accountEnv = {}, baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.ANTIGRAVITY_SOURCE_METADATA;
  delete env.AGY_ROUTER_ADMIN_KEY;
  if (accountEnv.homeDir) {
    env.HOME = String(accountEnv.homeDir);
    if (process.platform === "win32") env.USERPROFILE = String(accountEnv.homeDir);
  }
  if (accountEnv.isolated && accountEnv.homeDir) {
    env.XDG_CONFIG_HOME = path.join(accountEnv.homeDir, ".config");
    env.XDG_DATA_HOME = path.join(accountEnv.homeDir, ".local", "share");
    env.XDG_CACHE_HOME = path.join(accountEnv.homeDir, ".cache");
  }
  try {
    env.USER = env.USER || env.USERNAME || os.userInfo().username || "root";
  } catch {}
  env.SSH_CONNECTION = "1";
  return env;
}

export function sanitizeModelId(model, fallback = "gemini-4-hydrogen-medium") {
  let m = String(model || "").trim();
  m = m.replace(/^(?:agy-router|agy)\//i, "");
  if (!m) m = String(fallback || "gemini-4-hydrogen-medium").trim();
  if (!MODEL_ID_RE.test(m)) {
    const err = new Error(`Invalid model identifier: ${m}`);
    err.code = "invalid_model";
    err.status = 400;
    throw err;
  }
  return m;
}

export function sanitizeEffort(effort) {
  const e = String(effort || "").trim().toLowerCase();
  if (!e) return "";
  return VALID_EFFORTS.has(e) ? e : "";
}

export function estimateTokens(text) {
  const bytes = Buffer.byteLength(String(text || ""), "utf8");
  return bytes > 0 ? Math.max(1, Math.ceil(bytes / 4)) : 0;
}

export function isRateLimitOrQuotaError(msg) {
  const s = String(msg || "").toLowerCase();
  return /\b429\b|rate.?limit|quota|exhausted|resource_exhausted|too many requests|limit reached|limit exceeded|capacity|try again later/.test(s);
}

export function isAuthError(msg) {
  const s = String(msg || "").toLowerCase();
  return /please sign in|not signed in|not authenticated|unauthenticated|\b401\b|invalid_grant|token expired|re-?login|agy login|no credentials/.test(s);
}

export function classifyError(message, exitCode = null) {
  const text = String(message || "").trim() || (exitCode !== null ? `AGY CLI exited with code ${exitCode}` : "AGY CLI error");
  if (isAuthError(text)) {
    return { code: "account_auth_error", status: 401, retryable: true, isQuota: false, isAuth: true, message: text };
  }
  if (isRateLimitOrQuotaError(text)) {
    return { code: "rate_limit_exceeded", status: 429, retryable: true, isQuota: true, isAuth: false, message: text };
  }
  if (/timed? ?out|deadline exceeded|etimedout/i.test(text)) {
    return { code: "upstream_timeout", status: 504, retryable: true, isQuota: false, isAuth: false, message: text };
  }
  if (/invalid model|unknown model|model not found/i.test(text)) {
    return { code: "model_not_found", status: 400, retryable: false, isQuota: false, isAuth: false, message: text };
  }
  if (/enoent|spawn .* failed/i.test(text)) {
    return { code: "cli_unavailable", status: 503, retryable: false, isQuota: false, isAuth: false, message: text };
  }
  return { code: "upstream_error", status: 502, retryable: true, isQuota: false, isAuth: false, message: text };
}

function resolveTranscriptPaths(agyHome, convId) {
  const safeId = String(convId || "").trim();
  if (!agyHome || !/^[a-zA-Z0-9-]+$/.test(safeId)) return null;
  const brainRoot = path.resolve(String(agyHome), "brain");
  const logsDir = path.resolve(brainRoot, safeId, ".system_generated", "logs");
  if (!logsDir.startsWith(brainRoot + path.sep)) return null;
  try {
    const realBrain = fs.realpathSync(brainRoot);
    if (!fs.existsSync(logsDir)) return null;
    const realLogs = fs.realpathSync(logsDir);
    if (!realLogs.startsWith(realBrain + path.sep)) return null;
    return { realBrain, realLogs };
  } catch {
    return null;
  }
}

function resolveSafeTranscriptFile(paths, filename) {
  if (!paths) return "";
  const fp = path.join(paths.realLogs, filename);
  try {
    if (!fs.existsSync(fp)) return "";
    const realFp = fs.realpathSync(fp);
    if (!realFp.startsWith(paths.realBrain + path.sep)) return "";
    const st = fs.statSync(realFp);
    return st.isFile() ? realFp : "";
  } catch {
    return "";
  }
}

function readJsonlRows(filePath) {
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") rows.push(obj);
    } catch {}
  }
  return rows;
}

export function readTranscriptThinking(agyHome, convId, cache = null) {
  const paths = resolveTranscriptPaths(agyHome, convId);
  if (!paths) return "";
  const tp = resolveSafeTranscriptFile(paths, "transcript.jsonl");
  if (!tp) return "";
  const fullTp = resolveSafeTranscriptFile(paths, "transcript_full.jsonl");

  let st;
  try {
    st = fs.statSync(tp);
  } catch {
    return "";
  }
  if (!st.isFile() || st.size <= 0) return "";

  let fullSt = null;
  if (fullTp) {
    try { fullSt = fs.statSync(fullTp); } catch {}
  }
  const fullSizeNow = fullSt && fullSt.isFile() ? fullSt.size : -1;
  const fullMtimeNow = fullSt && fullSt.isFile() ? fullSt.mtimeMs : -1;
  if (
    cache
    && cache.logsDir === paths.realLogs
    && cache.size === st.size
    && cache.mtimeMs === st.mtimeMs
    && cache.fullSize === fullSizeNow
    && cache.fullMtimeMs === fullMtimeNow
  ) {
    return cache.text || "";
  }

  const rows = readJsonlRows(tp);
  const stepMap = new Map();
  const compactIdxCount = new Map();
  const truncatedKeys = new Set();
  const truncatedIndices = new Set();

  for (const obj of rows) {
    if (obj.type !== "PLANNER_RESPONSE") continue;
    const idx = Number.isFinite(obj.step_index) ? obj.step_index : -1;
    const createdAt = typeof obj.created_at === "string" ? obj.created_at : "";
    const key = idx >= 0 ? `${idx}|${createdAt}` : `row|${stepMap.size}|${createdAt}`;
    const isTrunc = Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes("thinking");
    const txt = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
    const hadKey = stepMap.has(key);
    if (txt) {
      stepMap.set(key, { idx, createdAt, text: txt });
    } else if (isTrunc && !hadKey) {
      stepMap.set(key, { idx, createdAt, text: "" });
    }
    if (!hadKey && idx >= 0 && stepMap.has(key)) {
      compactIdxCount.set(idx, (compactIdxCount.get(idx) || 0) + 1);
    }
    if (isTrunc) {
      truncatedKeys.add(key);
      if (idx >= 0) truncatedIndices.add(idx);
    }
  }

  if (truncatedKeys.size > 0 && fullTp && fullSizeNow > 0) {
    const fullRows = readJsonlRows(fullTp);
    const fullByKey = new Map();
    const fullIdxEntries = new Map();
    const claimedKeys = new Set();
    for (const key of stepMap.keys()) {
      if (!truncatedKeys.has(key)) claimedKeys.add(key);
    }
    for (const obj of fullRows) {
      if (obj.type !== "PLANNER_RESPONSE") continue;
      const txt = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
      if (!txt) continue;
      const idx = Number.isFinite(obj.step_index) ? obj.step_index : -1;
      const createdAt = typeof obj.created_at === "string" ? obj.created_at : "";
      const key = idx >= 0 ? `${idx}|${createdAt}` : "";
      if (key && truncatedKeys.has(key)) {
        fullByKey.set(key, txt);
        claimedKeys.add(key);
      }
      if (idx >= 0 && truncatedIndices.has(idx)) {
        if (!fullIdxEntries.has(idx)) fullIdxEntries.set(idx, []);
        fullIdxEntries.get(idx).push({ createdAt, key, text: txt });
      }
    }
    for (const key of truncatedKeys) {
      const cur = stepMap.get(key);
      if (!cur) continue;
      let replacement = fullByKey.get(key) || "";
      if (!replacement && cur.idx >= 0) {
        const candidates = (fullIdxEntries.get(cur.idx) || []).filter((c) => !claimedKeys.has(c.key));
        if (candidates.length === 1) {
          const cand = candidates[0];
          if (!cur.createdAt || !cand.createdAt || compactIdxCount.get(cur.idx) === 1) {
            replacement = cand.text;
            claimedKeys.add(cand.key);
          }
        }
      }
      if (replacement) stepMap.set(key, { idx: cur.idx, createdAt: cur.createdAt, text: replacement });
    }
  }

  const out = Array.from(stepMap.values()).map((v) => v.text).filter(Boolean).join("\n\n").trim();
  if (cache) {
    cache.logsDir = paths.realLogs;
    cache.size = st.size;
    cache.mtimeMs = st.mtimeMs;
    cache.fullSize = fullSizeNow;
    cache.fullMtimeMs = fullMtimeNow;
    cache.text = out;
  }
  return out;
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      parts.push(block);
    } else if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image_url" || block.type === "image") {
      parts.push("[Image attachment omitted: text-only CLI route]");
    } else if (typeof block.content === "string") {
      parts.push(block.content);
    } else if (typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function buildServerToolsHint(env = process.env) {
  const enabled = ["read_file", "view_file", "search_web"];
  const allowImageGen = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_IMAGE_GEN || "").trim().toLowerCase());
  const allowSubagents = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_SUBAGENTS || "").trim().toLowerCase());
  const allowHostTools = ["1", "true", "yes"].includes(String(env.AGY_ROUTER_ALLOW_HOST_TOOLS || "").trim().toLowerCase());
  if (allowImageGen) enabled.push("generate_image");
  if (allowSubagents) enabled.push("invoke_subagent (termasuk image-generator / Nano Banana)");
  if (allowHostTools) enabled.push("run_command", "edit_file", "write_file");
  return `[Catatan AGY Router Server: Selain instruksi/aksi client di atas, kamu TETAP memiliki akses langsung ke tool internal berikut: ${enabled.join(", ")}. Gunakan langsung bila user memintanya.]`;
}

export function flattenMessages({ system = "", messages = [], stop = null, maxBytes = 120000 } = {}) {
  const sysParts = [];
  const extractedSys = extractTextContent(system).trim();
  if (extractedSys) sysParts.push(extractedSys);
  const toolsHint = buildServerToolsHint(process.env);
  if (toolsHint) sysParts.push(toolsHint);

  const turns = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user").toLowerCase();
    const text = extractTextContent(msg.content).trim();
    if (role === "system" || role === "developer") {
      if (text) sysParts.push(text);
      continue;
    }
    if (!text) continue;
    if (role === "assistant") {
      turns.push({ role: "Assistant", text });
    } else if (role === "tool") {
      const label = msg.name ? `Tool(${String(msg.name).slice(0, 40)})` : "Tool";
      turns.push({ role: label, text });
    } else {
      turns.push({ role: "User", text });
    }
  }

  const framing = "Respond directly to the user request as a stateless text API completion. Do not call local tools, read files, browse, or execute commands.";
  const sections = [framing];

  if (sysParts.length > 0) {
    sections.push(`System Instructions:\n${sysParts.join("\n\n")}`);
  }

  if (Array.isArray(stop) && stop.length > 0) {
    const cleanStops = stop.map((s) => String(s)).filter(Boolean).slice(0, 4);
    if (cleanStops.length > 0) {
      sections.push(`Stop before emitting any of these sequences: ${JSON.stringify(cleanStops)}`);
    }
  } else if (typeof stop === "string" && stop) {
    sections.push(`Stop before emitting this sequence: ${JSON.stringify(stop)}`);
  }

  if (turns.length === 1 && turns[0].role === "User" && sysParts.length === 0) {
    sections.push(turns[0].text);
  } else if (turns.length > 0) {
    const formatted = turns.map((t) => `${t.role}:\n${t.text}`).join("\n\n");
    sections.push(`Conversation:\n${formatted}\n\nRespond as Assistant to the latest User message.`);
  }

  let prompt = sections.join("\n\n");
  if (prompt.startsWith("-")) prompt = " " + prompt;

  const byteLen = Buffer.byteLength(prompt, "utf8");
  if (byteLen > maxBytes) {
    const err = new Error(`Prompt exceeds maximum CLI argument size (${byteLen} > ${maxBytes} bytes). Shorten conversation history and retry.`);
    err.code = "prompt_too_large";
    err.status = 400;
    throw err;
  }

  return prompt;
}

export function normalizeUsage(rawUsage, promptText = "", responseText = "") {
  if (rawUsage && typeof rawUsage === "object") {
    const input = Math.max(0, Number(rawUsage.input_tokens ?? rawUsage.inputTokens ?? rawUsage.prompt_tokens ?? 0));
    const output = Math.max(0, Number(rawUsage.output_tokens ?? rawUsage.outputTokens ?? rawUsage.completion_tokens ?? 0));
    const thinking = Math.max(0, Number(rawUsage.thinking_tokens ?? rawUsage.thinkingTokens ?? 0));
    const cache = Math.max(0, Number(rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens ?? rawUsage.cached_tokens ?? 0));
    const total = Math.max(input + output, Number(rawUsage.total_tokens ?? rawUsage.totalTokens ?? 0));
    if (total > 0 || input > 0 || output > 0) {
      return {
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: thinking,
        cache_read_tokens: cache,
        total_tokens: total,
        estimated: false,
      };
    }
  }
  const input = estimateTokens(promptText);
  const output = estimateTokens(responseText);
  return {
    input_tokens: input,
    output_tokens: output,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: input + output,
    estimated: true,
  };
}

export function execAgyCommand({
  agyBin = "/usr/local/bin/agy",
  args = [],
  env = {},
  timeoutMs = 25000,
  signal = null,
  cwd = null,
  maxBuffer = 4 * 1024 * 1024,
} = {}) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    let tempCwd = "";
    let runCwd = cwd;
    let timer = null;
    let killTimer = null;

    if (!runCwd) {
      try {
        tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-router-cmd-"));
        runCwd = tempCwd;
      } catch {
        runCwd = os.tmpdir();
      }
    }

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (tempCwd) {
        try { fs.rmSync(tempCwd, { recursive: true, force: true }); } catch {}
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...result,
        durationMs: Math.max(0, Date.now() - startMs),
      });
    };

    if (signal?.aborted) {
      return finish({ ok: false, code: null, signal: "ABORTED", stdout: "", stderr: "", error: "Aborted", aborted: true, timedOut: false });
    }

    let child;
    try {
      child = spawn(agyBin, args, {
        cwd: runCwd,
        env: buildChildEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      return finish({ ok: false, code: null, signal: null, stdout: "", stderr: "", error: err.message, aborted: false, timedOut: false });
    }

    const stopChild = () => {
      if (!child || child.killed) return;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stopChild();
      }, timeoutMs);
    }

    child.stdout.on("data", (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ ok: false, code: null, signal: null, stdout, stderr, error: err.message, aborted, timedOut });
    });
    child.on("close", (code, sig) => {
      const ok = !aborted && !timedOut && code === 0;
      const errMsg = aborted
        ? "Aborted"
        : timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : (ok ? "" : (stripNoise(stderr) || stripNoise(stdout) || `Exited with code ${code ?? sig ?? "unknown"}`));
      finish({ ok, code, signal: sig, stdout, stderr, error: errMsg, aborted, timedOut });
    });
  });
}

export function runAgyPrint({
  agyBin = "/usr/local/bin/agy",
  model = "gemini-4-hydrogen-medium",
  effort = "",
  prompt = "",
  system = "",
  messages = null,
  stop = null,
  env = {},
  timeoutMs = 180000,
  signal = null,
  useNoServer = true,
  denyTools = true,
  maxPromptBytes = 120000,
  cwd = null,
  onEvent = null,
} = {}) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    let safeModel;
    let finalPrompt;
    let tempPromptFile = "";
    const hardMaxPromptBytes = Math.max(maxPromptBytes, 4 * 1024 * 1024);
    try {
      safeModel = sanitizeModelId(model);
      finalPrompt = Array.isArray(messages) && messages.length > 0
        ? flattenMessages({ system, messages, stop, maxBytes: hardMaxPromptBytes })
        : flattenMessages({
            system,
            messages: [{ role: "user", content: String(prompt || "") }],
            stop,
            maxBytes: hardMaxPromptBytes,
          });
    } catch (err) {
      resolve({
        ok: false,
        text: "",
        thinking: "",
        usage: null,
        conversationId: "",
        model: String(model || ""),
        durationMs: 0,
        aborted: false,
        timedOut: false,
        error: err.message,
        errorInfo: {
          code: err.code || "invalid_request",
          status: err.status || 400,
          retryable: false,
          isQuota: false,
          isAuth: false,
          message: err.message,
        },
      });
      return;
    }

    const safeEffort = sanitizeEffort(effort);
    const args = [];
    if (useNoServer) args.push("--no-server");
    args.push("--disable-slash-commands");
    args.push("--output-format", "stream-json");
    args.push("--model", safeModel);
    if (safeEffort) args.push("--effort", safeEffort);
    const uploadDir = path.join(os.tmpdir(), "agy-router-uploads");
    try { fs.mkdirSync(uploadDir, { recursive: true }); } catch {}
    args.push("--add-dir", uploadDir);
    if (denyTools) {
      args.push("--settings", buildDenyToolsSettingsJson(process.env));
      args.push("--dangerously-skip-permissions");
    }
    if (timeoutMs > 0) {
      const sec = Math.max(5, Math.ceil(timeoutMs / 1000));
      args.push("--print-timeout", `${sec}s`);
    }
    const promptBytes = Buffer.byteLength(finalPrompt, "utf8");
    if (promptBytes > maxPromptBytes) {
      try {
        const fname = `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.txt`;
        tempPromptFile = path.join(uploadDir, fname);
        fs.writeFileSync(tempPromptFile, finalPrompt, { encoding: "utf8", mode: 0o600 });
        finalPrompt = [
          "The full conversation / document context exceeds the CLI argument length limit, so it has been saved to a temporary UTF-8 text file:",
          tempPromptFile,
          "",
          `Size: ${promptBytes} bytes.`,
          "Use read_file on that file to read the relevant content (read from the end/latest sections first if it is a long conversation, using StartLine/EndLine or ByteOffset as needed), and respond directly and accurately to the latest User request inside it. Do not modify files or execute commands."
        ].join("\n");
      } catch (writeErr) {
        if (tempPromptFile) {
          try { fs.unlinkSync(tempPromptFile); } catch {}
          tempPromptFile = "";
        }
        resolve({
          ok: false,
          text: "",
          thinking: "",
          usage: null,
          conversationId: "",
          model: safeModel,
          durationMs: 0,
          aborted: false,
          timedOut: false,
          error: `Prompt too large (${promptBytes} bytes) and failed to offload: ${writeErr.message}`,
          errorInfo: {
            code: "prompt_too_large",
            status: 400,
            retryable: false,
            isQuota: false,
            isAuth: false,
            message: `Prompt too large (${promptBytes} bytes) and failed to offload: ${writeErr.message}`,
          },
        });
        return;
      }
    }
    args.push("-p", finalPrompt);

    let tempCwd = "";
    let runCwd = cwd;
    if (!runCwd) {
      try {
        tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-router-req-"));
        runCwd = tempCwd;
      } catch {
        runCwd = os.tmpdir();
      }
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let lineBuf = "";
    let errBuf = "";
    let plainStdout = "";
    let streamText = "";
    let streamThinking = "";
    let emittedThinking = "";
    let conversationId = "";
    let finalRes = null;
    let spawnErr = "";
    let sawJsonLine = false;
    let timer = null;
    let killTimer = null;
    let thinkPollTimer = null;
    const childEnv = buildChildEnv(env);
    const agyHome = childEnv.HOME ? path.join(childEnv.HOME, ".gemini", "antigravity-cli") : "";
    const transcriptCache = { logsDir: "", size: -1, mtimeMs: -1, fullSize: -1, fullMtimeMs: -1, text: "" };

    const emit = (ev) => {
      if (typeof onEvent === "function") {
        try { onEvent(ev); } catch {}
      }
    };

    const syncTranscriptThinking = (force = false) => {
      if (!agyHome || !conversationId || streamThinking) return;
      const txText = readTranscriptThinking(agyHome, conversationId, force ? null : transcriptCache);
      if (!txText || txText === emittedThinking) return;
      if (!emittedThinking) {
        emit({ type: "thinking", text: txText });
      } else if (txText.startsWith(emittedThinking)) {
        emit({ type: "thinking", text: txText.slice(emittedThinking.length) });
      } else {
        // Rare rewrite case: avoid duplicating already-streamed thinking in OpenAI delta
        const suffix = txText.length > emittedThinking.length ? txText.slice(emittedThinking.length) : "";
        if (suffix) emit({ type: "thinking", text: suffix });
      }
      emittedThinking = txText;
    };

    const startThinkPolling = () => {
      if (thinkPollTimer || !agyHome || !conversationId) return;
      thinkPollTimer = setInterval(() => {
        if (!settled) syncTranscriptThinking(false);
      }, 350);
    };

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (thinkPollTimer) { clearInterval(thinkPollTimer); thinkPollTimer = null; }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (tempPromptFile) {
        try { fs.unlinkSync(tempPromptFile); } catch {}
      }
      if (tempCwd) {
        try { fs.rmSync(tempCwd, { recursive: true, force: true }); } catch {}
      }
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...payload,
        model: safeModel,
        durationMs: Math.max(0, Date.now() - startMs),
      });
    };

    if (signal?.aborted) {
      return finish({
        ok: false,
        text: "",
        thinking: "",
        usage: null,
        conversationId: "",
        aborted: true,
        timedOut: false,
        error: "Request aborted by client",
        errorInfo: { code: "aborted", status: 499, retryable: false, isQuota: false, isAuth: false, message: "Request aborted by client" },
      });
    }

    let child;
    try {
      child = spawn(agyBin, args, {
        cwd: runCwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      const errorInfo = classifyError(`Spawn error: ${err.message}`);
      return finish({
        ok: false,
        text: "",
        thinking: "",
        usage: null,
        conversationId: "",
        aborted: false,
        timedOut: false,
        error: errorInfo.message,
        errorInfo,
      });
    }

    const stopChild = () => {
      if (!child || child.killed) return;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      // Allow slight grace beyond --print-timeout so CLI exits cleanly with JSON result first.
      timer = setTimeout(() => {
        timedOut = true;
        stopChild();
      }, timeoutMs + 5000);
    }

    let lastResponseStepIndex = -1;
    const handleLine = (rawLine) => {
      const line = String(rawLine || "").trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        if (plainStdout.length < 2 * 1024 * 1024) {
          plainStdout += (plainStdout ? "\n" : "") + line;
        }
        return;
      }
      if (!ev || typeof ev !== "object") return;
      sawJsonLine = true;

      if (ev.conversation_id && !conversationId) {
        conversationId = String(ev.conversation_id);
        startThinkPolling();
      }

      if (ev.event === "step_update" && ev.step_update) {
        const su = ev.step_update;
        if (su.conversation_id && !conversationId) {
          conversationId = String(su.conversation_id);
          startThinkPolling();
        }
        if (su.step_type === "agent_response" && typeof su.text_delta === "string" && su.text_delta) {
          syncTranscriptThinking(false);
          const stepIdx = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : -1;
          if (stepIdx !== -1 && lastResponseStepIndex !== -1 && stepIdx !== lastResponseStepIndex) {
            const sep = streamText.endsWith("\n\n") ? "" : (streamText.endsWith("\n") ? "\n" : "\n\n");
            if (sep) {
              if (streamText.length < 4 * 1024 * 1024) streamText += sep;
              emit({ type: "delta", text: sep });
            }
          }
          if (stepIdx !== -1) lastResponseStepIndex = stepIdx;
          if (streamText.length < 4 * 1024 * 1024) streamText += su.text_delta;
          emit({ type: "delta", text: su.text_delta });
        } else if (
          su.step_type === "thinking"
          || typeof su.thinking_delta === "string"
          || typeof su.thought_delta === "string"
        ) {
          const td = su.thinking_delta || su.thought_delta || su.text_delta || "";
          if (td) {
            if (streamThinking.length < 2 * 1024 * 1024) streamThinking += td;
            emittedThinking += td;
            emit({ type: "thinking", text: td });
          }
        }
        return;
      }

      if (ev.event === "result" && ev.result) {
        finalRes = ev.result;
        if (finalRes.conversation_id && !conversationId) {
          conversationId = String(finalRes.conversation_id);
        }
        syncTranscriptThinking(true);
        return;
      }

      // Compatibility fallback for simplified single-JSON output (`--output-format json`)
      if (typeof ev.response === "string" || typeof ev.status === "string" || ev.error) {
        finalRes = {
          ...(finalRes || {}),
          ...ev,
        };
      }
    };

    child.stdout.on("data", (chunk) => {
      if (lineBuf.length < 8 * 1024 * 1024) {
        lineBuf += chunk.toString("utf8");
      }
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const l of lines) handleLine(l);
    });

    child.stderr.on("data", (chunk) => {
      if (errBuf.length < 256 * 1024) errBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      spawnErr = err.message;
    });

    child.on("close", (code, sig) => {
      if (lineBuf.trim()) {
        handleLine(lineBuf);
        lineBuf = "";
      }

      const finalThinking = streamThinking || emittedThinking;
      if (aborted) {
        return finish({
          ok: false,
          text: streamText,
          thinking: finalThinking,
          usage: null,
          conversationId,
          aborted: true,
          timedOut: false,
          error: "Request aborted by client",
          errorInfo: { code: "aborted", status: 499, retryable: false, isQuota: false, isAuth: false, message: "Request aborted by client" },
        });
      }

      if (timedOut) {
        const msg = `AGY request timed out after ${timeoutMs}ms`;
        const errorInfo = classifyError(msg, code);
        return finish({
          ok: false,
          text: streamText,
          thinking: finalThinking,
          usage: null,
          conversationId,
          aborted: false,
          timedOut: true,
          error: msg,
          errorInfo,
        });
      }

      const cleanErr = stripNoise(spawnErr || errBuf);
      if (finalRes && String(finalRes.status || "").toUpperCase() === "ERROR") {
        const msg = String(finalRes.error || cleanErr || "AGY CLI returned ERROR status");
        const errorInfo = classifyError(msg, code);
        return finish({
          ok: false,
          text: streamText,
          thinking: finalThinking,
          usage: null,
          conversationId,
          aborted: false,
          timedOut: false,
          error: msg,
          errorInfo,
        });
      }

      syncTranscriptThinking(true);
      const resolvedThinking = streamThinking || emittedThinking;
      const fallbackText = !sawJsonLine ? stripNoise(plainStdout) : "";
      const rawResp = (finalRes && typeof finalRes.response === "string") ? finalRes.response : "";
      const finalText = rawResp || streamText || fallbackText;
      const abnormalExit = (code !== 0 && code !== null) || Boolean(sig) || Boolean(spawnErr);

      if ((!finalText && (abnormalExit || !finalRes || cleanErr)) || (abnormalExit && !finalRes)) {
        const msg = cleanErr || (sig ? `AGY process killed by signal ${sig}` : `AGY process exited abnormally (code ${code ?? "?"})`);
        const errorInfo = classifyError(msg, code);
        return finish({
          ok: false,
          text: finalText,
          thinking: resolvedThinking,
          usage: null,
          conversationId,
          aborted: false,
          timedOut: false,
          error: msg,
          errorInfo,
        });
      }

      // Emit any tail not already streamed via step_update text_delta.
      if (finalText && !streamText) {
        emit({ type: "delta", text: finalText });
      } else if (finalText && finalText.startsWith(streamText) && finalText.length > streamText.length) {
        emit({ type: "delta", text: finalText.slice(streamText.length) });
      }

      const usage = normalizeUsage(finalRes?.usage, finalPrompt, finalText);
      emit({ type: "usage", usage });

      return finish({
        ok: true,
        text: finalText,
        thinking: resolvedThinking,
        usage,
        conversationId,
        aborted: false,
        timedOut: false,
        error: "",
        errorInfo: null,
      });
    });
  });
}
