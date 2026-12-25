import crypto from "node:crypto";
import { saveBase64ToTemp } from "./openai.js";
import { estimateTokensFromText } from "./openai.js";

/**
 * Send an Anthropic-formatted JSON error response.
 */
export function sendAnthropicError(res, status, message, type = "invalid_request_error") {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
  }
  res.end(JSON.stringify({
    type: "error",
    error: {
      type: String(type || "api_error"),
      message: String(message || "Internal server error")
    }
  }));
}

/**
 * Map a thrown Error / router failure object to an HTTP status + Anthropic error tuple.
 */
export function mapErrorToAnthropic(err) {
  const rawStatus = Number(err?.statusCode || err?.status || 0);
  const code = err?.code || null;
  const msg = String(err?.message || "Upstream inference failed.");
  const lower = msg.toLowerCase();

  if (rawStatus === 401 || code === "invalid_api_key") {
    return { status: 401, type: "authentication_error", message: msg };
  }
  if (rawStatus === 403 || code === "permission_denied" || code === "model_not_allowed") {
    return { status: 403, type: "permission_error", message: msg };
  }
  if (rawStatus === 404 || code === "model_not_found") {
    return { status: 404, type: "not_found_error", message: msg };
  }
  if (rawStatus === 400 || code === "invalid_request") {
    return { status: 400, type: "invalid_request_error", message: msg };
  }
  if (rawStatus === 429 || code === "rate_limit_exceeded" || code === "quota_exceeded" || lower.includes("rate limit") || lower.includes("quota")) {
    return { status: 429, type: "rate_limit_error", message: msg };
  }
  if (rawStatus === 503 || code === "no_eligible_account" || code === "service_unavailable") {
    return { status: 529, type: "overloaded_error", message: msg };
  }
  if (rawStatus === 504 || code === "timeout" || lower.includes("timed out") || lower.includes("timeout")) {
    return { status: 504, type: "api_error", message: msg };
  }
  if (rawStatus === 499 || err?.name === "AbortError" || code === "aborted") {
    return { status: 499, type: "api_error", message: "Client closed request." };
  }
  if (rawStatus >= 400 && rawStatus <= 599) {
    return { status: rawStatus, type: rawStatus >= 500 ? "api_error" : "invalid_request_error", message: msg };
  }
  return { status: 502, type: "api_error", message: msg };
}

/**
 * Safely extract Anthropic system field (string or array of text blocks).
 */
export function extractAnthropicSystem(system) {
  if (!system) return "";
  if (typeof system === "string") return system.trim();
  if (!Array.isArray(system)) return String(system).trim();
  const out = [];
  for (const block of system) {
    if (typeof block === "string") {
      out.push(block);
    } else if (block && typeof block === "object" && typeof block.text === "string") {
      out.push(block.text);
    }
  }
  return out.join("\n\n").trim();
}

/**
 * Safely flatten Anthropic message content (string or block array) to text.
 */
export function extractAnthropicContent(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content);

  const out = [];
  for (const block of content) {
    if (typeof block === "string") {
      out.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const type = String(block.type || "").toLowerCase();
    if (type === "text" && typeof block.text === "string") {
      out.push(block.text);
    } else if (type === "image") {
      const src = block.source && typeof block.source === "object" ? block.source : {};
      if (src.type === "base64" && src.data) {
        try {
          const savedPath = saveBase64ToTemp(src.media_type || "image/png", src.data);
          out.push(savedPath
            ? `[Lampiran gambar tersimpan di: ${savedPath} — gunakan tool read_file pada path tersebut untuk melihat isinya]`
            : "[image attachment omitted]");
        } catch {
          out.push("[image attachment omitted]");
        }
      } else if (src.type === "url" && src.url) {
        out.push(`[image: ${String(src.url).slice(0, 200)}]`);
      } else {
        out.push("[image attachment omitted]");
      }
    } else if (type === "document") {
      const src = block.source && typeof block.source === "object" ? block.source : {};
      if (src.type === "text" && typeof src.data === "string") {
        out.push(src.data.slice(0, 64_000));
      } else if (src.type === "base64" && src.data) {
        try {
          const savedPath = saveBase64ToTemp(src.media_type || "application/octet-stream", src.data);
          out.push(savedPath
            ? `[Lampiran dokumen tersimpan di: ${savedPath} — gunakan tool read_file pada path tersebut untuk membacanya]`
            : "[document attachment omitted]");
        } catch {
          out.push("[document attachment omitted]");
        }
      } else {
        out.push("[document attachment omitted]");
      }
    } else if (type === "tool_use") {
      const name = String(block.name || "tool").slice(0, 80);
      const inputStr = block.input !== undefined ? JSON.stringify(block.input).slice(0, 500) : "{}";
      out.push(`[tool_use ${name}(${inputStr})]`);
    } else if (type === "tool_result") {
      const inner = extractAnthropicContent(block.content);
      const id = String(block.tool_use_id || "tool").slice(0, 80);
      out.push(`[tool_result ${id}]\n${inner}`);
    } else if (type === "thinking" && typeof block.thinking === "string") {
      // Skip internal thinking history to avoid polluting stateless prompt
      continue;
    } else if (typeof block.text === "string") {
      out.push(block.text);
    }
  }
  return out.join("\n").trim();
}

/**
 * Normalize Anthropic /v1/messages payload into `{ systemPrompt, messages }`.
 */
export function normalizeAnthropicMessages(body) {
  const systemPrompt = extractAnthropicSystem(body?.system);
  const rawMessages = body?.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { ok: false, error: "'messages' must be a non-empty array." };
  }
  const messages = [];
  for (const entry of rawMessages) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, error: "Each item in 'messages' must be an object." };
    }
    const role = String(entry.role || "").trim().toLowerCase();
    if (role !== "user" && role !== "assistant") {
      return { ok: false, error: `Invalid message role '${role}'. Expected 'user' or 'assistant'.` };
    }
    messages.push({ role, content: extractAnthropicContent(entry.content) });
  }
  return { ok: true, systemPrompt, messages };
}

function mapStopReason(finishReason) {
  const r = String(finishReason || "").toLowerCase();
  if (r === "length" || r === "max_tokens") return "max_tokens";
  if (r === "stop_sequence") return "stop_sequence";
  return "end_turn";
}

function writeSseEvent(res, eventName, data) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}

/**
 * Handle POST /v1/messages (Anthropic Messages API compatible).
 */
export async function handleAnthropicMessages(req, res, { body, keyInfo, requestId, runInference, getDefaultModel, checkModelAllowed }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendAnthropicError(res, 400, "Request body must be a valid JSON object.");
  }

  const normalized = normalizeAnthropicMessages(body);
  if (!normalized.ok) {
    return sendAnthropicError(res, 400, normalized.error, "invalid_request_error");
  }

  if (body.max_tokens !== undefined && (!Number.isFinite(Number(body.max_tokens)) || Number(body.max_tokens) <= 0)) {
    return sendAnthropicError(res, 400, "'max_tokens' must be a positive integer.", "invalid_request_error");
  }

  const defaultModel = typeof getDefaultModel === "function" ? getDefaultModel() : "";
  const requestedModel = String(body.model || defaultModel || "").trim();
  if (!requestedModel) {
    return sendAnthropicError(res, 400, "'model' is required.", "invalid_request_error");
  }

  if (typeof checkModelAllowed === "function") {
    const allowedCheck = checkModelAllowed(keyInfo, requestedModel);
    if (!allowedCheck.ok) {
      return sendAnthropicError(
        res,
        allowedCheck.status || 403,
        allowedCheck.error || `Model '${requestedModel}' is not allowed for this API key.`,
        "permission_error"
      );
    }
  }

  const stream = body.stream === true;
  const messageId = `msg_${crypto.randomBytes(12).toString("hex")}`;
  const reqId = requestId || `req_${crypto.randomBytes(8).toString("hex")}`;
  const anthropicVersion = String(req.headers["anthropic-version"] || "2023-06-01").slice(0, 32);
  const promptText = [normalized.systemPrompt, ...normalized.messages.map((m) => m.content)].filter(Boolean).join("\n");
  const estimatedInputTokens = estimateTokensFromText(promptText);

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
  let blockStarted = false;
  let accumulatedText = "";
  let actualModel = requestedModel;
  const metaHeaders = {
    "x-agy-router-request-id": reqId,
    "anthropic-version": anthropicVersion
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
    writeSseEvent(res, "message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        content: [],
        model: actualModel,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: estimatedInputTokens,
          output_tokens: 0
        }
      }
    });
    writeSseEvent(res, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" }
    });
    blockStarted = true;
  };

  if (stream) {
    heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed || abortController.signal.aborted) {
        cleanup();
        return;
      }
      ensureSseStarted();
      try { res.write(": keepalive\n\n"); } catch {}
    }, 15_000);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
  }

  try {
    const result = await runInference({
      protocol: "anthropic",
      requestId: reqId,
      model: requestedModel,
      systemPrompt: normalized.systemPrompt,
      messages: normalized.messages,
      stream,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      maxTokens: body.max_tokens !== undefined ? Number(body.max_tokens) : 4096,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stop: body.stop_sequences,
      keyInfo,
      signal: abortController.signal,
      onMeta: applyMeta,
      onDelta: (deltaText) => {
        if (!stream || !deltaText || res.writableEnded || res.destroyed) return;
        ensureSseStarted();
        accumulatedText += deltaText;
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: deltaText }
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
    const stopReason = mapStopReason(result?.finishReason);
    const inputTokens = Number(result?.usage?.inputTokens ?? result?.usage?.prompt_tokens ?? 0) || estimatedInputTokens;
    const outputTokens = Number(result?.usage?.outputTokens ?? result?.usage?.completion_tokens ?? 0) || estimateTokensFromText(finalText);

    if (stream) {
      ensureSseStarted();
      if (!accumulatedText && finalText) {
        accumulatedText = finalText;
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: finalText }
        });
      }
      if (blockStarted) {
        writeSseEvent(res, "content_block_stop", { type: "content_block_stop", index: 0 });
      }
      writeSseEvent(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: outputTokens }
      });
      writeSseEvent(res, "message_stop", { type: "message_stop" });
      res.end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...metaHeaders
    });
    res.end(JSON.stringify({
      id: messageId,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: finalText }],
      model: actualModel,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens
      }
    }));
  } catch (err) {
    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }
    const mapped = mapErrorToAnthropic(err);
    if (sseStarted) {
      writeSseEvent(res, "error", {
        type: "error",
        error: {
          type: mapped.type,
          message: mapped.message
        }
      });
      res.end();
      return;
    }
    sendAnthropicError(res, mapped.status, mapped.message, mapped.type);
  } finally {
    cleanup();
  }
}
