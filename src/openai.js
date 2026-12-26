import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const UPLOAD_DIR = path.join(os.tmpdir(), "agy-router-uploads");

export function saveDataUrlToTemp(rawUrl) {
  const m = String(rawUrl || "").match(/^data:([a-zA-Z0-9.+/-]+);base64,(.+)$/s);
  if (!m) return null;
  return saveBase64ToTemp(m[1], m[2]);
}

export function saveBase64ToTemp(rawMime, rawBase64) {
  const mime = String(rawMime || "application/octet-stream").toLowerCase().trim();
  const b64 = String(rawBase64 || "").replace(/\s+/g, "");
  if (!b64) return null;
  const extMap = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/json": "json",
  };
  const ext = extMap[mime] || mime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin";
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const filePath = path.join(UPLOAD_DIR, `${crypto.randomUUID()}.${ext}`);
  fs.writeFileSync(filePath, Buffer.from(b64, "base64"), { mode: 0o600 });
  return filePath;
}

/**
 * Send an OpenAI-formatted JSON error response.
 */
export function sendOpenAiError(res, status, message, type = "invalid_request_error", code = null, param = null) {
  if (res.writableEnded || res.destroyed) return;
  const payload = {
    error: {
      message: String(message || "Internal server error"),
      type: String(type || "server_error"),
      param: param ?? null,
      code: code ?? null
    }
  };
  if (!res.headersSent) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
  }
  res.end(JSON.stringify(payload));
}

/**
 * Map a thrown Error / router failure object to an HTTP status + OpenAI error tuple.
 */
export function mapErrorToOpenAi(err) {
  const rawStatus = Number(err?.statusCode || err?.status || 0);
  const code = err?.code || null;
  const msg = String(err?.message || "Upstream inference failed.");
  const lower = msg.toLowerCase();

  if (rawStatus === 401 || code === "invalid_api_key") {
    return { status: 401, type: "authentication_error", code: code || "invalid_api_key", message: msg };
  }
  if (rawStatus === 403 || code === "permission_denied" || code === "model_not_allowed") {
    return { status: 403, type: "permission_error", code: code || "permission_denied", message: msg };
  }
  if (rawStatus === 404 || code === "model_not_found") {
    return { status: 404, type: "invalid_request_error", code: code || "model_not_found", message: msg };
  }
  if (rawStatus === 400 || code === "invalid_request") {
    return { status: 400, type: "invalid_request_error", code: code || "invalid_request", message: msg };
  }
  if (rawStatus === 429 || code === "rate_limit_exceeded" || code === "quota_exceeded" || lower.includes("rate limit") || lower.includes("quota")) {
    return {
      status: 429,
      type: "rate_limit_error",
      code: code || (lower.includes("quota") ? "insufficient_quota" : "rate_limit_exceeded"),
      message: msg
    };
  }
  if (rawStatus === 504 || code === "timeout" || lower.includes("timed out") || lower.includes("timeout")) {
    return { status: 504, type: "server_error", code: code || "timeout", message: msg };
  }
  if (rawStatus === 503 || code === "no_eligible_account" || code === "service_unavailable") {
    return { status: 503, type: "server_error", code: code || "service_unavailable", message: msg };
  }
  if (rawStatus === 499 || err?.name === "AbortError" || code === "aborted") {
    return { status: 499, type: "client_closed_request", code: "request_aborted", message: "Client closed request." };
  }
  if (rawStatus >= 400 && rawStatus <= 599) {
    return {
      status: rawStatus,
      type: rawStatus >= 500 ? "server_error" : "invalid_request_error",
      code: code || null,
      message: msg
    };
  }
  return { status: 502, type: "server_error", code: code || "upstream_error", message: msg };
}

/**
 * Safely flatten OpenAI message content (string or multimodal array) to plain text.
 */
export function extractOpenAiContent(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content);

  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").toLowerCase();
    if ((type === "text" || type === "input_text" || type === "output_text") && typeof item.text === "string") {
      parts.push(item.text);
    } else if (type === "image_url" || type === "input_image") {
      const rawUrl = typeof item.image_url === "string" ? item.image_url : item.image_url?.url || "";
      if (rawUrl.startsWith("data:")) {
        try {
          const savedPath = saveDataUrlToTemp(rawUrl);
          if (savedPath) {
            parts.push(`[Lampiran gambar tersimpan di: ${savedPath} — gunakan tool read_file pada path tersebut untuk melihat isinya]`);
          } else {
            parts.push("[image attachment omitted]");
          }
        } catch {
          parts.push("[image attachment omitted]");
        }
      } else if (rawUrl) {
        parts.push(`[image: ${rawUrl.slice(0, 200)}]`);
      } else {
        parts.push("[image attachment omitted]");
      }
    } else if (type === "input_audio") {
      parts.push("[audio attachment omitted]");
    } else if (type === "file") {
      const name = String(item.file?.filename || item.filename || "file").slice(0, 120);
      const rawData = item.file?.file_data || item.file_data || "";
      if (typeof rawData === "string" && rawData.startsWith("data:")) {
        try {
          const savedPath = saveDataUrlToTemp(rawData);
          if (savedPath) {
            parts.push(`[Lampiran file "${name}" tersimpan di: ${savedPath} — panggil tool read_file pada path tersebut untuk membacanya]`);
          } else {
            parts.push(`[file attachment omitted: ${name}]`);
          }
        } catch {
          parts.push(`[file attachment omitted: ${name}]`);
        }
      } else {
        parts.push(`[file attachment omitted: ${name}]`);
      }
    } else if (typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

/**
 * Normalize OpenAI messages array into `{ systemPrompt, messages }` for stateless CLI execution.
 */
export function normalizeOpenAiMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { ok: false, error: "'messages' must be a non-empty array." };
  }

  const systemParts = [];
  const messages = [];

  for (const entry of rawMessages) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, error: "Each item in 'messages' must be an object." };
    }
    const role = String(entry.role || "").trim().toLowerCase();
    if (!role) {
      return { ok: false, error: "Each message must include a valid 'role'." };
    }

    let text = extractOpenAiContent(entry.content);

    if (role === "assistant" && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      const callSummaries = entry.tool_calls.map((tc) => {
        const fn = tc?.function?.name || "tool";
        const args = tc?.function?.arguments ? String(tc.function.arguments).slice(0, 500) : "{}";
        return `[tool_call ${fn}(${args})]`;
      });
      text = [text, ...callSummaries].filter(Boolean).join("\n");
    }

    if (role === "system" || role === "developer") {
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "tool" || role === "function") {
      const toolName = entry.name || entry.tool_call_id || "tool";
      messages.push({ role: "user", content: `[tool_result ${String(toolName).slice(0, 80)}]\n${text}` });
      continue;
    }

    if (role !== "user" && role !== "assistant") {
      messages.push({ role: "user", content: `[${role}] ${text}` });
      continue;
    }

    messages.push({ role, content: text });
  }

  if (messages.length === 0 && systemParts.length === 0) {
    return { ok: false, error: "No usable message content provided." };
  }
  if (messages.length === 0) {
    messages.push({ role: "user", content: "Continue." });
  }

  return {
    ok: true,
    systemPrompt: systemParts.join("\n\n").trim(),
    messages
  };
}

export function estimateTokensFromText(text) {
  const s = String(text || "");
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / 4));
}

function normalizeUsage(rawUsage, promptText, outputText) {
  const inTok = Number(rawUsage?.inputTokens ?? rawUsage?.prompt_tokens ?? rawUsage?.input ?? 0);
  const outTok = Number(rawUsage?.outputTokens ?? rawUsage?.completion_tokens ?? rawUsage?.output ?? 0);
  const totalTok = Number(rawUsage?.totalTokens ?? rawUsage?.total_tokens ?? rawUsage?.total ?? 0);
  const promptTokens = inTok > 0 ? inTok : estimateTokensFromText(promptText);
  const completionTokens = outTok > 0 ? outTok : estimateTokensFromText(outputText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTok > 0 ? totalTok : promptTokens + completionTokens
  };
}

function formatModelItem(m, fallbackCreated) {
  if (typeof m === "string") {
    return {
      id: m,
      object: "model",
      created: fallbackCreated,
      owned_by: "agy-router",
      label: m
    };
  }
  return {
    id: String(m.id || m.model || ""),
    object: "model",
    created: Number(m.created || fallbackCreated),
    owned_by: String(m.ownedBy || m.owned_by || "agy-router"),
    label: String(m.label || m.name || m.id || "")
  };
}

function modelMatchesPattern(modelId, pattern) {
  const m = String(modelId || "").trim().toLowerCase().replace(/^(agy-router|agy)\//, "");
  const p = String(pattern || "").trim().toLowerCase().replace(/^(agy-router|agy)\//, "");
  if (!p) return false;
  if (p === "*") return true;
  if (p.endsWith("*")) return m.startsWith(p.slice(0, -1));
  return m === p;
}

function filterModelsForKey(models, keyInfo) {
  const allowed = Array.isArray(keyInfo?.allowedModels) ? keyInfo.allowedModels.filter(Boolean) : [];
  if (!allowed.length) return models;
  return models.filter((m) => allowed.some((pattern) => modelMatchesPattern(m.id, pattern)));
}

/**
 * Handle GET /v1/models (and alias GET /models).
 */
export async function handleOpenAiListModels(req, res, { listModels, keyInfo }) {
  try {
    const result = await listModels({ force: false });
    const nowSec = Math.floor(Date.now() / 1000);
    const rawList = Array.isArray(result) ? result : (Array.isArray(result?.models) ? result.models : []);
    const formatted = filterModelsForKey(
      rawList.map((m) => formatModelItem(m, nowSec)).filter((m) => Boolean(m.id)),
      keyInfo
    );
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(JSON.stringify({ object: "list", data: formatted }));
  } catch (err) {
    const mapped = mapErrorToOpenAi(err);
    if (jsonStarted) {
      res.end(JSON.stringify({
        error: {
          message: mapped.message,
          type: mapped.type,
          param: null,
          code: mapped.code
        }
      }));
      return;
    }
    sendOpenAiError(res, mapped.status, mapped.message, mapped.type, mapped.code);
  }
}

function writeSseChunk(res, obj) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
  return true;
}

/**
 * Handle POST /v1/chat/completions (both streaming SSE and non-streaming JSON).
 */
export async function handleOpenAiChatCompletions(req, res, { body, keyInfo, requestId, runInference, getDefaultModel, checkModelAllowed }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendOpenAiError(res, 400, "Request body must be a valid JSON object.");
  }

  const normalized = normalizeOpenAiMessages(body.messages);
  if (!normalized.ok) {
    return sendOpenAiError(res, 400, normalized.error, "invalid_request_error", "invalid_messages", "messages");
  }

  const defaultModel = typeof getDefaultModel === "function" ? getDefaultModel() : "";
  const requestedModel = String(body.model || defaultModel || "").trim();
  if (!requestedModel) {
    return sendOpenAiError(res, 400, "'model' is required.", "invalid_request_error", "model_required", "model");
  }

  if (typeof checkModelAllowed === "function") {
    const allowedCheck = checkModelAllowed(keyInfo, requestedModel);
    if (!allowedCheck.ok) {
      return sendOpenAiError(
        res,
        allowedCheck.status || 403,
        allowedCheck.error || `Model '${requestedModel}' is not allowed for this API key.`,
        "permission_error",
        "model_not_allowed",
        "model"
      );
    }
  }

  const stream = body.stream === true;
  const includeUsageInStream = Boolean(body.stream_options && body.stream_options.include_usage === true);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const reqId = requestId || `req_${crypto.randomBytes(8).toString("hex")}`;
  const promptText = [normalized.systemPrompt, ...normalized.messages.map((m) => m.content)].filter(Boolean).join("\n");

  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!res.writableEnded && !abortController.signal.aborted) {
      abortController.abort(new Error("Client disconnected"));
    }
  };
  req.on("aborted", onDisconnect);
  res.on("close", onDisconnect);

  let heartbeatTimer = null;
  const cleanup = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    req.off("aborted", onDisconnect);
    res.off("close", onDisconnect);
  };

  let sseStarted = false;
  let roleSent = false;
  let accumulatedText = "";
  let accumulatedThinking = "";
  let actualModel = requestedModel;
  let metaHeaders = {
    "x-agy-router-request-id": reqId
  };

  const applyMeta = (meta) => {
    if (!meta || typeof meta !== "object") return;
    if (meta.model) actualModel = String(meta.model);
    if (meta.accountId || meta.accountLabel) {
      metaHeaders["x-agy-router-account"] = String(meta.accountId || meta.accountLabel).replace(/[\r\n]/g, " ").slice(0, 80);
    }
    if (meta.failover !== undefined) {
      metaHeaders["x-agy-router-failover"] = meta.failover ? "1" : "0";
    }
  };

  const ensureSseStarted = () => {
    if (sseStarted || res.writableEnded || res.destroyed) return;
    sseStarted = true;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      ...metaHeaders
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
  };

  const sendRoleChunk = () => {
    if (roleSent || !sseStarted) return;
    roleSent = true;
    writeSseChunk(res, {
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: actualModel,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
    });
  };

  let jsonStarted = false;
  const ensureJsonStarted = () => {
    if (jsonStarted || res.writableEnded || res.destroyed) return;
    jsonStarted = true;
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      ...metaHeaders
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
  };

  // Cloudflare HTTP 524 triggers if origin sends no bytes for ~100s.
  // Keep both streaming (SSE comment) and non-streaming (RFC 8259 leading JSON whitespace) alive every 15s.
  heartbeatTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed || abortController.signal.aborted) {
      cleanup();
      return;
    }
    if (stream) {
      ensureSseStarted();
      try { res.write(": keepalive\n\n"); } catch {}
    } else {
      ensureJsonStarted();
      try { res.write(" "); } catch {}
    }
  }, 15_000);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  try {
    const result = await runInference({
      protocol: "openai",
      requestId: reqId,
      model: requestedModel,
      systemPrompt: normalized.systemPrompt,
      messages: normalized.messages,
      stream,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : (typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : undefined),
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stop: body.stop,
      keyInfo,
      signal: abortController.signal,
      onMeta: applyMeta,
      onThinking: (thinkingText) => {
        if (!stream || !thinkingText || res.writableEnded || res.destroyed) return;
        ensureSseStarted();
        sendRoleChunk();
        accumulatedThinking += thinkingText;
        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: actualModel,
          choices: [{ index: 0, delta: { reasoning_content: thinkingText }, finish_reason: null }]
        });
      },
      onDelta: (deltaText) => {
        if (!stream || !deltaText || res.writableEnded || res.destroyed) return;
        ensureSseStarted();
        sendRoleChunk();
        accumulatedText += deltaText;
        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: actualModel,
          choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }]
        });
      }
    });

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    if (result?.meta) applyMeta(result.meta);
    if (result?.model) actualModel = String(result.model);
    if (result?.accountId && !metaHeaders["x-agy-router-account"]) {
      metaHeaders["x-agy-router-account"] = String(result.accountId).replace(/[\r\n]/g, " ").slice(0, 80);
    }
    if (result?.failover !== undefined && !metaHeaders["x-agy-router-failover"]) {
      metaHeaders["x-agy-router-failover"] = result.failover ? "1" : "0";
    }

    const finalText = typeof result?.text === "string" && result.text.length > 0 ? result.text : accumulatedText;
    const finishReason = result?.finishReason || "stop";
    const usage = normalizeUsage(result?.usage, promptText, finalText);

    if (stream) {
      ensureSseStarted();
      sendRoleChunk();
      if (!accumulatedText && finalText) {
        accumulatedText = finalText;
        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: actualModel,
          choices: [{ index: 0, delta: { content: finalText }, finish_reason: null }]
        });
      }
      writeSseChunk(res, {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: actualModel,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
      });
      if (includeUsageInStream) {
        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: actualModel,
          choices: [],
          usage
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (!jsonStarted) {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...metaHeaders
      });
    }
    res.end(JSON.stringify({
      id: completionId,
      object: "chat.completion",
      created,
      model: actualModel,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: finalText,
            ...((result?.thinking || accumulatedThinking) ? { reasoning_content: result?.thinking || accumulatedThinking } : {})
          },
          finish_reason: finishReason
        }
      ],
      usage
    }));
  } catch (err) {
    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }
    const mapped = mapErrorToOpenAi(err);
    if (sseStarted) {
      writeSseChunk(res, {
        error: {
          message: mapped.message,
          type: mapped.type,
          param: null,
          code: mapped.code
        }
      });
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    sendOpenAiError(res, mapped.status, mapped.message, mapped.type, mapped.code);
  } finally {
    cleanup();
  }
}
