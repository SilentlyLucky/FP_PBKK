/**
 * Streaming chat client for the v4 math and coding solvers. A direct port of
 * `vllm_chat` in promptlab-pilot/common.py, so the app samples the same way the
 * benchmark did: SSE stream, reasoning captured separately, native tool calls,
 * and a repetition guard that stops looping generations early.
 */

export type StreamStop = "done" | "length" | "repeat" | "timeout";

export interface StreamToolCall {
  id: string | null;
  type: "function";
  function: { name: string; arguments: string };
}

export type StreamMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: StreamToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export interface StreamChatRequest {
  messages: StreamMessage[];
  think: boolean;
  temperature: number;
  topP: number;
  topK?: number;
  maxTokens: number;
  seed?: number;
  presencePenalty?: number;
  tools?: readonly Record<string, unknown>[];
  timeoutMs?: number;
}

export interface StreamChatResult {
  content: string;
  thinking: string;
  toolCalls: StreamToolCall[];
  outTokens: number;
  promptTokens: number | null;
  stop: StreamStop;
  seconds: number;
  /** max_tokens actually sent after clamping to the server context. */
  maxTokens: number;
}

export type StreamChat = (
  request: StreamChatRequest,
  signal: AbortSignal,
) => Promise<StreamChatResult>;

export class VllmStreamError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "VllmStreamError";
  }
}

/** True when the tail of text is a loop: the last 60 chars occur 4+ times in the last 1500. */
export function isRepetitive(text: string): boolean {
  if (text.length < 600) return false;
  const tail = text.slice(-60);
  if (new Set(tail).size < 4) return true;
  const window = text.slice(-1500);
  let count = 0;
  let at = window.indexOf(tail);
  while (at !== -1) {
    count += 1;
    if (count >= 4) return true;
    at = window.indexOf(tail, at + 1);
  }
  return false;
}

interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** Folds one parsed SSE chunk into the running result. Exported for tests. */
export function applyStreamChunk(
  state: {
    content: string;
    thinking: string;
    chunks: number;
    outTokens: number;
    promptTokens: number | null;
    stop: StreamStop | null;
    tools: Map<number, StreamToolCall>;
  },
  chunk: unknown,
): void {
  if (!chunk || typeof chunk !== "object") return;
  const record = chunk as {
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    choices?: unknown;
  };
  if (record.usage && typeof record.usage === "object") {
    if (typeof record.usage.prompt_tokens === "number")
      state.promptTokens = record.usage.prompt_tokens;
    if (typeof record.usage.completion_tokens === "number")
      state.outTokens = record.usage.completion_tokens;
  }
  if (!Array.isArray(record.choices)) return;
  for (const choice of record.choices as Array<Record<string, unknown>>) {
    const delta = (choice.delta ?? {}) as {
      content?: unknown;
      reasoning?: unknown;
      reasoning_content?: unknown;
      tool_calls?: unknown;
    };
    const content = typeof delta.content === "string" ? delta.content : "";
    const reasoning =
      typeof delta.reasoning === "string"
        ? delta.reasoning
        : typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : "";
    const toolDeltas = Array.isArray(delta.tool_calls)
      ? (delta.tool_calls as ToolCallDelta[])
      : [];
    if (content || reasoning || toolDeltas.length) {
      state.chunks += 1;
      state.outTokens = Math.max(state.outTokens, state.chunks);
    }
    state.content += content;
    state.thinking += reasoning;
    for (const toolDelta of toolDeltas) {
      const index = toolDelta.index ?? 0;
      const slot = state.tools.get(index) ?? {
        id: null,
        type: "function" as const,
        function: { name: "", arguments: "" },
      };
      if (toolDelta.id) slot.id = toolDelta.id;
      slot.function.name += toolDelta.function?.name ?? "";
      slot.function.arguments += toolDelta.function?.arguments ?? "";
      state.tools.set(index, slot);
    }
    const finish = choice.finish_reason;
    if (typeof finish === "string" && finish)
      state.stop = finish === "length" ? "length" : "done";
  }
}

interface ServerInfo {
  maxModelLen: number;
}

const SAFETY_TOKENS = 64;
const TOOL_SCHEMA_TOKENS = 512;
const DEFAULT_TIMEOUT_MS = 900_000;

export interface VllmStreamConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Used only when the server does not report max_model_len. */
  fallbackContextTokens: number;
  fetchImpl?: typeof fetch;
}

function authHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

export function createVllmStreamChat(config: VllmStreamConfig): StreamChat {
  const fetchImpl = config.fetchImpl ?? fetch;
  const base = config.baseUrl.replace(/\/+$/u, "");
  const origin = new URL(base).origin;
  let serverInfo: Promise<ServerInfo> | null = null;

  const loadServerInfo = async (signal: AbortSignal): Promise<ServerInfo> => {
    try {
      const response = await fetchImpl(`${base}/models`, {
        headers: authHeaders(config.apiKey),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new Error("models");
      const body = (await response.json()) as {
        data?: Array<{ id?: unknown; max_model_len?: unknown }>;
      };
      const entry =
        body.data?.find((item) => item.id === config.model) ?? body.data?.[0];
      const reported = entry?.max_model_len;
      return {
        maxModelLen:
          typeof reported === "number" && reported > 0
            ? reported
            : config.fallbackContextTokens,
      };
    } catch {
      serverInfo = null;
      return { maxModelLen: config.fallbackContextTokens };
    }
  };

  const countPromptTokens = async (
    messages: StreamMessage[],
    signal: AbortSignal,
  ): Promise<number | null> => {
    try {
      const response = await fetchImpl(`${origin}/tokenize`, {
        method: "POST",
        headers: authHeaders(config.apiKey),
        body: JSON.stringify({ model: config.model, messages }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { count?: unknown };
      return typeof body.count === "number" ? body.count : null;
    } catch {
      return null;
    }
  };

  return async (request, outerSignal) => {
    const started = performance.now();
    const info = await (serverInfo ??= loadServerInfo(outerSignal));
    const promptCount = await countPromptTokens(request.messages, outerSignal);
    const promptEstimate =
      promptCount ??
      Math.ceil(
        request.messages.reduce((sum, m) => sum + m.content.length, 0) / 2,
      );
    const room =
      info.maxModelLen -
      promptEstimate -
      SAFETY_TOKENS -
      (request.tools?.length ? TOOL_SCHEMA_TOKENS : 0);
    const maxTokens = Math.min(request.maxTokens, room);
    if (maxTokens < 16) throw new VllmStreamError("VLLM_PROMPT_TOO_LONG");

    const body: Record<string, unknown> = {
      model: config.model,
      messages: request.messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: maxTokens,
      temperature: request.temperature,
      top_p: request.topP,
      top_k: request.topK ?? 20,
      chat_template_kwargs: { enable_thinking: request.think },
    };
    if (request.seed !== undefined) body.seed = request.seed;
    if (request.presencePenalty !== undefined)
      body.presence_penalty = request.presencePenalty;
    if (request.tools?.length) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }

    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const local = new AbortController();
    const signal = AbortSignal.any([outerSignal, local.signal]);
    const state = {
      content: "",
      thinking: "",
      chunks: 0,
      outTokens: 0,
      promptTokens: null as number | null,
      stop: null as StreamStop | null,
      tools: new Map<number, StreamToolCall>(),
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      local.abort();
    }, timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { ...authHeaders(config.apiKey), accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (outerSignal.aborted) throw outerSignal.reason ?? error;
      throw new VllmStreamError(
        timedOut ? "VLLM_TIMEOUT" : "VLLM_NETWORK_ERROR",
      );
    }
    if (!response.ok || !response.body) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      throw new VllmStreamError(`VLLM_HTTP_${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastGuardAt = 0;
    let finished = false;
    try {
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          try {
            applyStreamChunk(state, JSON.parse(data));
          } catch {
            continue;
          }
        }
        if (
          state.chunks >= lastGuardAt + 100 &&
          isRepetitive(state.thinking + state.content)
        ) {
          state.stop = "repeat";
          break;
        }
        if (state.chunks >= lastGuardAt + 100) lastGuardAt = state.chunks;
      }
    } catch (error) {
      if (outerSignal.aborted) throw outerSignal.reason ?? error;
      if (timedOut) state.stop = "timeout";
      else throw new VllmStreamError("VLLM_STREAM_ERROR");
    } finally {
      clearTimeout(timer);
      // Closing the stream aborts generation on the server.
      local.abort();
      await reader.cancel().catch(() => undefined);
    }
    if (outerSignal.aborted) throw outerSignal.reason;
    if (state.stop === null) {
      throw new VllmStreamError("VLLM_STREAM_INCOMPLETE");
    }
    return {
      content: state.content,
      thinking: state.thinking,
      toolCalls: [...state.tools.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => call),
      outTokens: state.outTokens,
      promptTokens: state.promptTokens,
      stop: state.stop,
      seconds: (performance.now() - started) / 1000,
      maxTokens,
    };
  };
}
