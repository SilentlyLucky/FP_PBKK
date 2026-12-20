import {
  ChatCompletionRequestSchema,
  ProviderCompletionSchema,
  type ChatCompletionRequestInput,
  type ProviderCompletion,
} from "@promptlab/contracts";

import {
  BoundedResponseReadError,
  readBoundedResponseBody,
} from "./bounded-response.js";

export const API_MODEL_PROVIDER_IDS = [
  "vllm_local",
  "openai_api",
  "anthropic_api",
  "gemini_api",
  "deepseek_api",
] as const;

export type ApiModelProviderId = (typeof API_MODEL_PROVIDER_IDS)[number];

export const OPENAI_RESPONSES_ENDPOINT =
  "https://api.openai.com/v1/responses" as const;
export const ANTHROPIC_MESSAGES_ENDPOINT =
  "https://api.anthropic.com/v1/messages" as const;
export const GEMINI_MODELS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models" as const;
export const DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT =
  "https://api.deepseek.com/chat/completions" as const;

export const DEFAULT_API_MODEL_PROVIDER_TIMEOUT_MS = 90_000;
export const DEFAULT_API_MODEL_PROVIDER_LIMITS = {
  maxRequestBytes: 2 * 1024 * 1024,
  maxResponseBytes: 2 * 1024 * 1024,
  maxErrorResponseBytes: 64 * 1024,
  maxInputTokens: 12_288,
  maxOutputTokens: 8_000,
  contextWindowTokens: 16_384,
  reserveTokens: 1_024,
} as const;

const MAX_API_MODEL_PROVIDER_TIMEOUT_MS = 150_000;
const MAX_API_MODEL_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_API_MODEL_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_API_MODEL_ERROR_BYTES = 1024 * 1024;
const MAX_API_MODEL_CONTEXT_TOKENS = 131_072;
const MAX_API_MODEL_OUTPUT_TOKENS = 8_000;
const API_REQUEST_FRAMING_TOKEN_UPPER_BOUND = 128;
const API_MESSAGE_FRAMING_TOKEN_UPPER_BOUND = 16;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_VISIBLE_TEXT_LENGTH = 100_000;
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function isSafeVllmBaseUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith("/v1")
    );
  } catch {
    return false;
  }
}

interface ProviderEnvironmentNames {
  readonly apiKey: string;
  readonly model: string;
  readonly models: string;
}

const ENVIRONMENT_NAMES: Readonly<
  Record<ApiModelProviderId, ProviderEnvironmentNames>
> = {
  vllm_local: {
    apiKey: "PROMPTLAB_VLLM_API_KEY",
    model: "PROMPTLAB_VLLM_MODEL",
    models: "PROMPTLAB_VLLM_MODELS",
  },
  openai_api: {
    apiKey: "PROMPTLAB_OPENAI_API_KEY",
    model: "PROMPTLAB_OPENAI_MODEL",
    models: "PROMPTLAB_OPENAI_MODELS",
  },
  anthropic_api: {
    apiKey: "PROMPTLAB_ANTHROPIC_API_KEY",
    model: "PROMPTLAB_ANTHROPIC_MODEL",
    models: "PROMPTLAB_ANTHROPIC_MODELS",
  },
  gemini_api: {
    apiKey: "PROMPTLAB_GEMINI_API_KEY",
    model: "PROMPTLAB_GEMINI_MODEL",
    models: "PROMPTLAB_GEMINI_MODELS",
  },
  deepseek_api: {
    apiKey: "PROMPTLAB_DEEPSEEK_API_KEY",
    model: "PROMPTLAB_DEEPSEEK_MODEL",
    models: "PROMPTLAB_DEEPSEEK_MODELS",
  },
};

export type ApiModelProviderConfigurationError =
  | "INVALID_DEFAULT_MODEL"
  | "INVALID_MODEL_ALLOW_LIST"
  | "DEFAULT_MODEL_NOT_ALLOWED";

/** Safe environment metadata; this type deliberately has no API key field. */
export interface ApiModelProviderEnvironmentStatus {
  readonly provider: ApiModelProviderId;
  readonly keyConfigured: boolean;
  readonly defaultModel: string | null;
  /** `null` means no allow-list was configured. */
  readonly allowedModels: readonly string[] | null;
  /** Safe model IDs useful for settings and selection interfaces. */
  readonly modelIds: readonly string[];
  readonly apiKeyEnvName: string;
  readonly modelEnvName: string;
  readonly modelsEnvName: string;
  readonly configurationError: ApiModelProviderConfigurationError | null;
}

export type ApiModelProviderErrorCode =
  | "PROVIDER_CONFIGURATION_INVALID"
  | "INVALID_REQUEST"
  | "MODEL_NOT_ALLOWED"
  | "REQUEST_TOO_LARGE"
  | "RESPONSE_TOO_LARGE"
  | "RESPONSE_INVALID"
  | "HTTP_ERROR"
  | "NETWORK_ERROR"
  | "REQUEST_ABORTED"
  | "REQUEST_TIMEOUT";

const ERROR_MESSAGES: Readonly<Record<ApiModelProviderErrorCode, string>> = {
  PROVIDER_CONFIGURATION_INVALID: "API model provider configuration is invalid",
  INVALID_REQUEST: "API model provider request is invalid",
  MODEL_NOT_ALLOWED: "Requested model is not allowed for this provider",
  REQUEST_TOO_LARGE: "API model provider request exceeds the configured limit",
  RESPONSE_TOO_LARGE:
    "API model provider response exceeds the configured limit",
  RESPONSE_INVALID: "API model provider returned an invalid response",
  HTTP_ERROR: "API model provider request failed",
  NETWORK_ERROR: "API model provider could not complete the request",
  REQUEST_ABORTED: "API model provider request was canceled",
  REQUEST_TIMEOUT: "API model provider request timed out",
};

export class ApiModelProviderError extends Error {
  readonly code: ApiModelProviderErrorCode;
  readonly responseStatus: number | null;

  constructor(code: ApiModelProviderErrorCode, responseStatus?: number) {
    super(ERROR_MESSAGES[code]);
    this.name = "ApiModelProviderError";
    this.code = code;
    this.responseStatus =
      Number.isSafeInteger(responseStatus) &&
      (responseStatus as number) >= 100 &&
      (responseStatus as number) <= 599
        ? (responseStatus as number)
        : null;
  }
}

export interface ApiModelProviderLimits {
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly maxErrorResponseBytes: number;
  /** Conservative UTF-8 upper-bound budget for the serialized request input. */
  readonly maxInputTokens: number;
  /** Maximum requested output tokens; requests are rejected rather than raised. */
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
  readonly reserveTokens: number;
}

export interface ApiModelProviderOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly limits?: Partial<ApiModelProviderLimits>;
  readonly allowedModels?: readonly string[] | null;
  readonly baseUrl?: string;
}

export interface ApiModelProviderRequestOptions {
  readonly signal?: AbortSignal;
  readonly beforeRequest?: () => void | Promise<void>;
  readonly onRequestStart?: () => void;
}

function isApiModelProviderId(value: string): value is ApiModelProviderId {
  return (API_MODEL_PROVIDER_IDS as readonly string[]).includes(value);
}

function isSafeModelId(value: string): boolean {
  return (
    value.length <= MAX_MODEL_ID_LENGTH &&
    (SAFE_MODEL_ID.test(value) || /^\w[\w.-]*(?:\/\w[\w.-]*)+$/u.test(value)) &&
    !value.includes("..")
  );
}

function environmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function parseEnvironmentModels(raw: string | undefined): {
  readonly models: readonly string[] | null;
  readonly invalid: boolean;
} {
  if (!raw) return { models: null, invalid: false };
  const entries = raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (entries.length === 0) return { models: null, invalid: false };
  if (entries.some((model) => !isSafeModelId(model))) {
    return { models: entries.filter(isSafeModelId), invalid: true };
  }
  return { models: [...new Set(entries)], invalid: false };
}

export function apiModelProviderStatusFromEnvironment(
  provider: ApiModelProviderId,
  env: NodeJS.ProcessEnv = process.env,
): ApiModelProviderEnvironmentStatus {
  const names = ENVIRONMENT_NAMES[provider];
  const rawDefaultModel = environmentValue(env, names.model);
  const defaultModel =
    rawDefaultModel && isSafeModelId(rawDefaultModel) ? rawDefaultModel : null;
  const parsedModels = parseEnvironmentModels(
    environmentValue(env, names.models),
  );
  let configurationError: ApiModelProviderConfigurationError | null = null;

  if (rawDefaultModel && !defaultModel) {
    configurationError = "INVALID_DEFAULT_MODEL";
  } else if (parsedModels.invalid) {
    configurationError = "INVALID_MODEL_ALLOW_LIST";
  } else if (
    defaultModel &&
    parsedModels.models &&
    !parsedModels.models.includes(defaultModel)
  ) {
    configurationError = "DEFAULT_MODEL_NOT_ALLOWED";
  }

  const allowedModels = parsedModels.models;
  const modelIds = allowedModels ?? (defaultModel ? [defaultModel] : []);
  return {
    provider,
    keyConfigured:
      provider === "vllm_local"
        ? Boolean(environmentValue(env, "PROMPTLAB_VLLM_BASE_URL"))
        : Boolean(environmentValue(env, names.apiKey)),
    defaultModel,
    allowedModels,
    modelIds,
    apiKeyEnvName: names.apiKey,
    modelEnvName: names.model,
    modelsEnvName: names.models,
    configurationError,
  };
}

/** A descriptive alias for callers that present provider settings. */
export const apiModelProviderConfigurationFromEnvironment =
  apiModelProviderStatusFromEnvironment;

interface TimedRequestSignal {
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly dispose: () => void;
}

function timedRequestSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): TimedRequestSignal {
  const controller = new AbortController();
  let timeoutElapsed = false;
  const abortFromCaller = () => controller.abort();
  if (callerSignal?.aborted) {
    controller.abort();
  } else {
    callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  }
  const timer = setTimeout(() => {
    timeoutElapsed = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timeoutElapsed,
    dispose: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", abortFromCaller);
    },
  };
}

function cancellationError(timed: TimedRequestSignal): ApiModelProviderError {
  return new ApiModelProviderError(
    timed.timedOut() ? "REQUEST_TIMEOUT" : "REQUEST_ABORTED",
  );
}

function normalizedLimits(
  overrides: Partial<ApiModelProviderLimits> = {},
): ApiModelProviderLimits {
  const limits = { ...DEFAULT_API_MODEL_PROVIDER_LIMITS, ...overrides };
  if (
    !Number.isSafeInteger(limits.maxRequestBytes) ||
    limits.maxRequestBytes < 1 ||
    limits.maxRequestBytes > MAX_API_MODEL_REQUEST_BYTES ||
    !Number.isSafeInteger(limits.maxResponseBytes) ||
    limits.maxResponseBytes < 1 ||
    limits.maxResponseBytes > MAX_API_MODEL_RESPONSE_BYTES ||
    !Number.isSafeInteger(limits.maxErrorResponseBytes) ||
    limits.maxErrorResponseBytes < 1 ||
    limits.maxErrorResponseBytes > MAX_API_MODEL_ERROR_BYTES ||
    limits.maxErrorResponseBytes > limits.maxResponseBytes ||
    !Number.isSafeInteger(limits.maxInputTokens) ||
    limits.maxInputTokens < 1 ||
    limits.maxInputTokens > MAX_API_MODEL_CONTEXT_TOKENS ||
    !Number.isSafeInteger(limits.maxOutputTokens) ||
    limits.maxOutputTokens < 1 ||
    limits.maxOutputTokens > MAX_API_MODEL_OUTPUT_TOKENS ||
    !Number.isSafeInteger(limits.contextWindowTokens) ||
    limits.contextWindowTokens < 1 ||
    limits.contextWindowTokens > MAX_API_MODEL_CONTEXT_TOKENS ||
    !Number.isSafeInteger(limits.reserveTokens) ||
    limits.reserveTokens < 1 ||
    limits.reserveTokens > limits.contextWindowTokens ||
    limits.maxInputTokens > limits.contextWindowTokens ||
    limits.maxOutputTokens > limits.contextWindowTokens
  ) {
    throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  return limits;
}

function safeTimeout(timeoutMs: number | undefined): number {
  const selected = timeoutMs ?? DEFAULT_API_MODEL_PROVIDER_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > MAX_API_MODEL_PROVIDER_TIMEOUT_MS
  ) {
    throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  return selected;
}

/**
 * A conservative guard only, not a tokenizer measurement. Count the complete
 * provider-specific JSON body in UTF-8 bytes and add the same fixed/message
 * framing allowance used by Campus preflight.
 */
/** Margin added to the tokenizer count so chat-template overhead is never undercounted. */
const VLLM_TOKENIZE_SAFETY_TOKENS = 64;
const VLLM_TOKENIZE_TIMEOUT_MS = 10_000;

/**
 * Exact input-token count from the local vLLM tokenizer (`/tokenize`), using the
 * model's own chat template. Fails closed: any tokenizer error rejects the request
 * instead of admitting it on a guess.
 */
async function vllmExactInputTokenUpperBound(input: {
  readonly baseUrl: string | undefined;
  readonly apiKey: string;
  readonly model: string;
  readonly messages: readonly {
    readonly role: string;
    readonly content: string;
  }[];
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<number> {
  if (!input.baseUrl) {
    throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  let tokenizeUrl: string;
  try {
    tokenizeUrl = `${new URL(input.baseUrl).origin}/tokenize`;
  } catch {
    throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  let response: Response;
  try {
    response = await input.fetchImpl(tokenizeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: input.model, messages: input.messages }),
      signal: AbortSignal.any([
        input.signal,
        AbortSignal.timeout(VLLM_TOKENIZE_TIMEOUT_MS),
      ]),
    });
  } catch {
    throw new ApiModelProviderError("NETWORK_ERROR");
  }
  if (!response.ok) throw new ApiModelProviderError("HTTP_ERROR");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
  const count = (body as { count?: unknown } | null)?.count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
  return count + VLLM_TOKENIZE_SAFETY_TOKENS;
}

function conservativeRequestInputTokenUpperBound(
  serializedBody: string,
  messageCount: number,
): number {
  return (
    new TextEncoder().encode(serializedBody).byteLength +
    API_REQUEST_FRAMING_TOKEN_UPPER_BOUND +
    API_MESSAGE_FRAMING_TOKEN_UPPER_BOUND * messageCount
  );
}

function messagePayload(
  messages: readonly { readonly role: string; readonly content: string }[],
): Array<{ role: string; content: string }> {
  return messages.map(({ role, content }) => ({ role, content }));
}

function splitSystemMessages(
  messages: readonly { readonly role: string; readonly content: string }[],
): {
  readonly system: string | undefined;
  readonly messages: Array<{ role: "user" | "assistant"; content: string }>;
} {
  const systems = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content);
  const contentMessages = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role as "user" | "assistant",
      content: message.content,
    }));
  if (contentMessages.length === 0) {
    throw new ApiModelProviderError("INVALID_REQUEST");
  }
  return {
    system: systems.length > 0 ? systems.join("\n\n") : undefined,
    messages: contentMessages,
  };
}

function geminiContents(
  messages: readonly { readonly role: string; readonly content: string }[],
): {
  readonly systemInstruction: { parts: Array<{ text: string }> } | undefined;
  readonly contents: Array<{
    role: "user" | "model";
    parts: Array<{ text: string }>;
  }>;
} {
  const { system, messages: contentMessages } = splitSystemMessages(messages);
  return {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: contentMessages.map(({ role, content }) => ({
      role: role === "assistant" ? "model" : "user",
      parts: [{ text: content }],
    })),
  };
}

function buildRequest(
  provider: ApiModelProviderId,
  request: ReturnType<typeof ChatCompletionRequestSchema.parse>,
  stream: boolean,
  apiKey: string,
  baseUrl?: string,
): {
  readonly url: string;
  readonly headers: HeadersInit;
  readonly body: string;
} {
  let url: string;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
  };
  let body: Record<string, unknown>;

  switch (provider) {
    case "vllm_local":
      if (!baseUrl)
        throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
      url = `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      body = {
        model: request.model,
        messages: messagePayload(request.messages),
        max_tokens: request.maxOutputTokens,
        stream,
        chat_template_kwargs: {
          enable_thinking:
            request.purpose === "target" && request.enableThinking === true,
        },
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        ...(request.temperature !== undefined
          ? { temperature: request.temperature }
          : {}),
        ...(request.topP !== undefined ? { top_p: request.topP } : {}),
        ...(request.topK !== undefined ? { top_k: request.topK } : {}),
        ...(request.presencePenalty !== undefined
          ? { presence_penalty: request.presencePenalty }
          : {}),
        ...(request.seed !== undefined ? { seed: request.seed } : {}),
        ...(request.jsonSchema
          ? {
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: request.jsonSchemaName ?? "workspace_planner_action",
                  schema: request.jsonSchema,
                  strict: true,
                },
              },
            }
          : {}),
      };
      break;
    case "openai_api":
      url = OPENAI_RESPONSES_ENDPOINT;
      headers.authorization = `Bearer ${apiKey}`;
      body = {
        model: request.model,
        input: messagePayload(request.messages),
        max_output_tokens: request.maxOutputTokens,
        store: false,
        ...(stream ? { stream: true } : {}),
      };
      break;
    case "anthropic_api": {
      url = ANTHROPIC_MESSAGES_ENDPOINT;
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      const split = splitSystemMessages(request.messages);
      body = {
        model: request.model,
        max_tokens: request.maxOutputTokens,
        messages: split.messages,
        ...(split.system ? { system: split.system } : {}),
        ...(stream ? { stream: true } : {}),
      };
      break;
    }
    case "gemini_api": {
      const model = encodeURIComponent(request.model);
      url = `${GEMINI_MODELS_ENDPOINT}/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      headers["x-goog-api-key"] = apiKey;
      const native = geminiContents(request.messages);
      body = {
        ...(native.systemInstruction
          ? { systemInstruction: native.systemInstruction }
          : {}),
        contents: native.contents,
        generationConfig: { maxOutputTokens: request.maxOutputTokens },
      };
      break;
    }
    case "deepseek_api":
      url = DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT;
      headers.authorization = `Bearer ${apiKey}`;
      body = {
        model: request.model,
        messages: messagePayload(request.messages),
        max_tokens: request.maxOutputTokens,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      };
      break;
  }

  return { url, headers, body: JSON.stringify(body) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeProviderText(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_VISIBLE_TEXT_LENGTH) {
    return null;
  }
  return value;
}

function collectTextParts(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const text: string[] = [];
  for (const part of value) {
    if (!isRecord(part)) continue;
    if (typeof part.text === "string") text.push(part.text);
    else if (typeof part.type === "string" && part.type === "refusal") {
      if (typeof part.refusal === "string") text.push(part.refusal);
    }
  }
  return text.join("");
}

function optionalSafeModel(value: unknown): string | null {
  return typeof value === "string" && isSafeModelId(value) ? value : null;
}

function optionalSafeId(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > 300 ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return null;
  }
  return value || null;
}

function usageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

interface UsageValues {
  readonly input?: unknown;
  readonly output?: unknown;
  readonly outputMissingReason?: string;
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
}

function usageMetric(
  value: unknown,
  now: string,
  method: string,
  missingReason: string,
): Record<string, unknown> {
  const normalized = usageNumber(value);
  return normalized === undefined
    ? { status: "unknown", value: null, reason: missingReason }
    : { status: "reported", value: normalized, observedAt: now, method };
}

function mapCompletion(input: {
  readonly provider: ApiModelProviderId;
  readonly requestedModel: string;
  readonly responseModel: unknown;
  readonly responseId: unknown;
  readonly text: string;
  readonly usage: UsageValues;
}): ProviderCompletion {
  const text = safeProviderText(input.text);
  if (text === null || !text.trim()) {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
  const now = new Date().toISOString();
  const inputTokens = usageNumber(input.usage.input);
  const outputTokens = usageNumber(input.usage.output);
  const usagePresent = inputTokens !== undefined && outputTokens !== undefined;
  const someUsagePresent =
    inputTokens !== undefined || outputTokens !== undefined;
  const completion = {
    provider: input.provider,
    requestedModel: input.requestedModel,
    responseModel: optionalSafeModel(input.responseModel),
    responseId: optionalSafeId(input.responseId),
    text,
    observedAt: now,
    usage: {
      inputTokens: usageMetric(
        input.usage.input,
        now,
        "Provider-reported input token count",
        "Provider did not report input token usage",
      ),
      outputTokens: usageMetric(
        input.usage.output,
        now,
        "Provider-reported output token count",
        input.usage.outputMissingReason ??
          "Provider did not report output token usage",
      ),
      cacheReadTokens: usageMetric(
        input.usage.cacheRead,
        now,
        "Provider-reported cache read token count",
        "Provider did not report cache read token usage",
      ),
      cacheWriteTokens: usageMetric(
        input.usage.cacheWrite,
        now,
        "Provider-reported cache write token count",
        "Provider did not report cache write token usage",
      ),
      completeness: usagePresent
        ? "complete"
        : someUsagePresent
          ? "partial"
          : "unknown",
      responseId: optionalSafeId(input.responseId),
      mapperVersion: "api-model-provider-v1",
    },
  };
  try {
    return ProviderCompletionSchema.parse(completion);
  } catch {
    // Keep schema failures free of response text, IDs, provider bodies, and keys.
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
}

function openAiUsage(value: unknown): UsageValues {
  if (!isRecord(value)) return {};
  const inputDetails = isRecord(value.input_tokens_details)
    ? value.input_tokens_details
    : undefined;
  return {
    input: value.input_tokens,
    output: value.output_tokens,
    cacheRead: inputDetails?.cached_tokens,
  };
}

function anthropicUsage(value: unknown): UsageValues {
  if (!isRecord(value)) return {};
  return {
    input: value.input_tokens,
    output: value.output_tokens,
    cacheRead: value.cache_read_input_tokens,
    cacheWrite: value.cache_creation_input_tokens,
  };
}

function geminiUsage(value: unknown): UsageValues {
  if (!isRecord(value)) return {};
  const candidatesTokenCount = usageNumber(value.candidatesTokenCount);
  const thoughtsWereReported = Object.hasOwn(value, "thoughtsTokenCount");
  const thoughtsTokenCount = thoughtsWereReported
    ? usageNumber(value.thoughtsTokenCount)
    : undefined;
  const combinedOutputTokens =
    candidatesTokenCount !== undefined && thoughtsTokenCount !== undefined
      ? candidatesTokenCount + thoughtsTokenCount
      : undefined;
  const validCombinedOutput =
    combinedOutputTokens !== undefined &&
    Number.isSafeInteger(combinedOutputTokens);
  let outputMissingReason: string | undefined;
  if (!validCombinedOutput) {
    if (candidatesTokenCount === undefined) {
      outputMissingReason = Object.hasOwn(value, "candidatesTokenCount")
        ? "Provider reported invalid candidate token usage"
        : "Provider did not report candidate token usage";
    } else if (!thoughtsWereReported) {
      outputMissingReason = "Provider did not report thinking token usage";
    } else if (thoughtsTokenCount === undefined) {
      outputMissingReason = "Provider reported invalid thinking token usage";
    } else {
      outputMissingReason = "Provider reported invalid output token usage";
    }
  }
  return {
    input: value.promptTokenCount,
    output: validCombinedOutput ? combinedOutputTokens : undefined,
    ...(outputMissingReason ? { outputMissingReason } : {}),
    cacheRead: value.cachedContentTokenCount,
  };
}

function deepSeekUsage(value: unknown): UsageValues {
  if (!isRecord(value)) return {};
  return {
    input: value.prompt_tokens,
    output: value.completion_tokens,
    cacheRead: value.prompt_cache_hit_tokens,
  };
}

function normalizeJsonResponse(
  provider: ApiModelProviderId,
  requestedModel: string,
  value: unknown,
): ProviderCompletion {
  if (!isRecord(value)) throw new ApiModelProviderError("RESPONSE_INVALID");

  switch (provider) {
    case "openai_api": {
      let text = typeof value.output_text === "string" ? value.output_text : "";
      if (!text) {
        const outputText: string[] = [];
        if (Array.isArray(value.output)) {
          for (const item of value.output) {
            if (!isRecord(item) || item.type !== "message") continue;
            outputText.push(collectTextParts(item.content));
          }
        }
        text = outputText.join("");
      }
      return mapCompletion({
        provider,
        requestedModel,
        responseModel: value.model,
        responseId: value.id,
        text,
        usage: openAiUsage(value.usage),
      });
    }
    case "anthropic_api":
      return mapCompletion({
        provider,
        requestedModel,
        responseModel: value.model,
        responseId: value.id,
        text: collectTextParts(value.content),
        usage: anthropicUsage(value.usage),
      });
    case "gemini_api": {
      const candidates = Array.isArray(value.candidates)
        ? value.candidates
        : [];
      const candidate = candidates.find(isRecord);
      const content =
        candidate && isRecord(candidate.content)
          ? candidate.content
          : undefined;
      const modelVersion = value.modelVersion;
      return mapCompletion({
        provider,
        requestedModel,
        responseModel: modelVersion,
        responseId: value.responseId,
        text: collectTextParts(content?.parts),
        usage: geminiUsage(value.usageMetadata),
      });
    }
    case "deepseek_api": {
      const choices = Array.isArray(value.choices) ? value.choices : [];
      const choice = choices.find(isRecord);
      const message =
        choice && isRecord(choice.message) ? choice.message : null;
      const text =
        typeof message?.content === "string"
          ? message.content
          : collectTextParts(message?.content);
      return mapCompletion({
        provider,
        requestedModel: requestedModel,
        responseModel: value.model,
        responseId: value.id,
        text,
        usage: deepSeekUsage(value.usage),
      });
    }
    case "vllm_local": {
      const choices = Array.isArray(value.choices) ? value.choices : [];
      const choice = choices.find(isRecord);
      const message =
        choice && isRecord(choice.message) ? choice.message : null;
      return mapCompletion({
        provider,
        requestedModel,
        responseModel: value.model,
        responseId: value.id,
        text:
          typeof message?.content === "string"
            ? message.content
            : collectTextParts(message?.content),
        usage: deepSeekUsage(value.usage),
      });
    }
  }
}

interface SseEvent {
  readonly event: string | null;
  readonly data: string;
}

function parseSseEvents(source: string): SseEvent[] {
  const events: SseEvent[] = [];
  let event: string | null = null;
  let data: string[] = [];
  const dispatch = () => {
    if (data.length > 0) events.push({ event, data: data.join("\n") });
    event = null;
    data = [];
  };

  for (const line of source.split(/\r?\n/)) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const value =
      separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  dispatch();
  return events;
}

function mergeUsage(current: UsageValues, next: UsageValues): UsageValues {
  return {
    ...current,
    ...(next.input === undefined ? {} : { input: next.input }),
    ...(next.output === undefined ? {} : { output: next.output }),
    ...(next.outputMissingReason === undefined
      ? {}
      : { outputMissingReason: next.outputMissingReason }),
    ...(next.cacheRead === undefined ? {} : { cacheRead: next.cacheRead }),
    ...(next.cacheWrite === undefined ? {} : { cacheWrite: next.cacheWrite }),
  };
}

function mergeGeminiUsageMetadata(
  current: Record<string, unknown>,
  next: unknown,
): Record<string, unknown> {
  return isRecord(next) ? { ...current, ...next } : current;
}

function eventObject(event: SseEvent): Record<string, unknown> | null {
  if (event.data === "[DONE]") return null;
  try {
    const parsed: unknown = JSON.parse(event.data);
    return isRecord(parsed) ? parsed : null;
  } catch {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
}

function appendStreamText(current: string, next: unknown): string {
  if (typeof next !== "string") return current;
  const combined = current + next;
  if (combined.length > MAX_VISIBLE_TEXT_LENGTH) {
    throw new ApiModelProviderError("RESPONSE_TOO_LARGE");
  }
  return combined;
}

function normalizeStreamResponse(
  provider: ApiModelProviderId,
  requestedModel: string,
  body: string,
): ProviderCompletion {
  const events = parseSseEvents(body);
  let text = "";
  let responseId: unknown;
  let responseModel: unknown;
  let usage: UsageValues = {};
  let geminiUsageMetadata: Record<string, unknown> = {};
  let finished = false;
  let recognized = false;

  for (const event of events) {
    if (event.data === "[DONE]") {
      finished = true;
      recognized = true;
      continue;
    }
    const payload = eventObject(event);
    if (!payload) throw new ApiModelProviderError("RESPONSE_INVALID");

    switch (provider) {
      case "openai_api": {
        const type =
          typeof payload.type === "string" ? payload.type : event.event;
        if (
          type === "error" ||
          type === "response.failed" ||
          type === "response.incomplete"
        ) {
          throw new ApiModelProviderError("RESPONSE_INVALID");
        }
        if (type === "response.output_text.delta") {
          recognized = true;
          text = appendStreamText(text, payload.delta);
        } else if (type === "response.completed") {
          recognized = true;
          finished = true;
          const response = isRecord(payload.response)
            ? payload.response
            : payload;
          responseId = response.id ?? responseId;
          responseModel = response.model ?? responseModel;
          usage = openAiUsage(response.usage);
          if (!text) {
            text =
              typeof response.output_text === "string"
                ? response.output_text
                : extractOpenAiOutputText(response.output);
          }
        } else if (type === "response.created") {
          const response = isRecord(payload.response)
            ? payload.response
            : payload;
          responseId = response.id ?? responseId;
          responseModel = response.model ?? responseModel;
        }
        break;
      }
      case "anthropic_api":
        if (payload.type === "error") {
          throw new ApiModelProviderError("RESPONSE_INVALID");
        } else if (payload.type === "message_start") {
          recognized = true;
          const message = isRecord(payload.message) ? payload.message : {};
          responseId = message.id ?? responseId;
          responseModel = message.model ?? responseModel;
          usage = mergeUsage(usage, anthropicUsage(message.usage));
        } else if (payload.type === "content_block_delta") {
          recognized = true;
          const delta = isRecord(payload.delta) ? payload.delta : {};
          if (delta.type === "text_delta")
            text = appendStreamText(text, delta.text);
        } else if (payload.type === "message_delta") {
          recognized = true;
          const deltaUsage = isRecord(payload.usage) ? payload.usage : {};
          usage = mergeUsage(usage, anthropicUsage(deltaUsage));
        } else if (payload.type === "message_stop") {
          recognized = true;
          finished = true;
        }
        break;
      case "gemini_api": {
        recognized = true;
        const candidates = Array.isArray(payload.candidates)
          ? payload.candidates
          : [];
        const candidate = candidates.find(isRecord);
        const content =
          candidate && isRecord(candidate.content)
            ? candidate.content
            : undefined;
        text = appendStreamText(text, collectTextParts(content?.parts));
        responseId = payload.responseId ?? responseId;
        responseModel = payload.modelVersion ?? responseModel;
        geminiUsageMetadata = mergeGeminiUsageMetadata(
          geminiUsageMetadata,
          payload.usageMetadata,
        );
        if (candidate?.finishReason) finished = true;
        break;
      }
      case "deepseek_api": {
        const choices = Array.isArray(payload.choices) ? payload.choices : [];
        const choice = choices.find(isRecord);
        if (choice) {
          recognized = true;
          const delta = isRecord(choice.delta) ? choice.delta : {};
          text = appendStreamText(text, delta.content);
          if (choice.finish_reason) finished = true;
        }
        responseId = payload.id ?? responseId;
        responseModel = payload.model ?? responseModel;
        const parsedUsage = deepSeekUsage(payload.usage);
        if (payload.usage) {
          recognized = true;
          usage = {
            input: parsedUsage.input ?? usage.input,
            output: parsedUsage.output ?? usage.output,
            cacheRead: parsedUsage.cacheRead ?? usage.cacheRead,
            cacheWrite: parsedUsage.cacheWrite ?? usage.cacheWrite,
          };
        }
        break;
      }
      case "vllm_local": {
        const choices = Array.isArray(payload.choices) ? payload.choices : [];
        const choice = choices.find(isRecord);
        if (choice) {
          recognized = true;
          const delta = isRecord(choice.delta) ? choice.delta : {};
          text = appendStreamText(text, delta.content);
          if (choice.finish_reason) finished = true;
        }
        responseId = payload.id ?? responseId;
        responseModel = payload.model ?? responseModel;
        const parsedUsage = deepSeekUsage(payload.usage);
        if (payload.usage) {
          recognized = true;
          usage = {
            input: parsedUsage.input ?? usage.input,
            output: parsedUsage.output ?? usage.output,
          };
        }
        break;
      }
    }
  }

  if (!recognized || !finished) {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
  if (provider === "gemini_api") {
    usage = geminiUsage(geminiUsageMetadata);
  }
  return mapCompletion({
    provider,
    requestedModel,
    responseModel,
    responseId,
    text,
    usage,
  });
}

function extractOpenAiOutputText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  return output
    .filter(isRecord)
    .filter((item) => item.type === "message")
    .map((item) => collectTextParts(item.content))
    .join("");
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new ApiModelProviderError("RESPONSE_INVALID");
  }
}

function responseReadError(
  error: unknown,
  timed: TimedRequestSignal,
): ApiModelProviderError {
  if (timed.signal.aborted) return cancellationError(timed);
  if (error instanceof BoundedResponseReadError) {
    return new ApiModelProviderError(
      error.reason === "too_large" ? "RESPONSE_TOO_LARGE" : "RESPONSE_INVALID",
    );
  }
  return new ApiModelProviderError("RESPONSE_INVALID");
}

async function awaitWithSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export class ApiModelProvider {
  readonly provider: ApiModelProviderId;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #limits: ApiModelProviderLimits;
  readonly #allowedModels: ReadonlySet<string> | null;
  readonly #baseUrl: string | undefined;

  constructor(
    provider: ApiModelProviderId,
    apiKey: string,
    options: ApiModelProviderOptions = {},
  ) {
    const normalizedKey = apiKey.trim();
    if (
      !isApiModelProviderId(provider) ||
      (!normalizedKey && provider !== "vllm_local")
    ) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    const baseUrl = options.baseUrl?.trim();
    if (provider === "vllm_local" && !isSafeVllmBaseUrl(baseUrl)) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    if (options.allowedModels?.some((model) => !isSafeModelId(model))) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    this.provider = provider;
    this.#apiKey = normalizedKey;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = safeTimeout(options.timeoutMs);
    this.#limits = normalizedLimits(options.limits);
    this.#allowedModels = options.allowedModels
      ? new Set(options.allowedModels)
      : null;
    this.#baseUrl = baseUrl;
  }

  async complete(
    rawRequest: ChatCompletionRequestInput,
    options: ApiModelProviderRequestOptions = {},
  ): Promise<ProviderCompletion> {
    return this.run(rawRequest, false, options);
  }

  async completeStreaming(
    rawRequest: ChatCompletionRequestInput,
    options: ApiModelProviderRequestOptions = {},
  ): Promise<ProviderCompletion> {
    return this.run(rawRequest, true, options);
  }

  private async run(
    rawRequest: ChatCompletionRequestInput,
    stream: boolean,
    options: ApiModelProviderRequestOptions,
  ): Promise<ProviderCompletion> {
    const parsedRequest = ChatCompletionRequestSchema.safeParse(rawRequest);
    if (!parsedRequest.success || !isSafeModelId(parsedRequest.data.model)) {
      throw new ApiModelProviderError("INVALID_REQUEST");
    }
    const request = parsedRequest.data;
    if (this.#allowedModels && !this.#allowedModels.has(request.model)) {
      throw new ApiModelProviderError("MODEL_NOT_ALLOWED");
    }
    if (request.maxOutputTokens > this.#limits.maxOutputTokens) {
      throw new ApiModelProviderError("REQUEST_TOO_LARGE");
    }
    if (this.provider === "openai_api" && request.maxOutputTokens < 16) {
      // Responses requires at least 16; never change the caller's requested cap.
      throw new ApiModelProviderError("INVALID_REQUEST");
    }

    const timed = timedRequestSignal(options.signal, this.#timeoutMs);
    if (timed.signal.aborted) {
      timed.dispose();
      throw cancellationError(timed);
    }

    try {
      let built: ReturnType<typeof buildRequest>;
      try {
        built = buildRequest(
          this.provider,
          request,
          stream,
          this.#apiKey,
          this.#baseUrl,
        );
      } catch (error) {
        if (error instanceof ApiModelProviderError) throw error;
        throw new ApiModelProviderError("INVALID_REQUEST");
      }
      const serializedRequestBytes = new TextEncoder().encode(
        built.body,
      ).byteLength;
      if (serializedRequestBytes > this.#limits.maxRequestBytes) {
        throw new ApiModelProviderError("REQUEST_TOO_LARGE");
      }
      const inputTokenUpperBound =
        this.provider === "vllm_local"
          ? await vllmExactInputTokenUpperBound({
              baseUrl: this.#baseUrl,
              apiKey: this.#apiKey,
              model: request.model,
              messages: request.messages,
              signal: timed.signal,
              fetchImpl: this.#fetch,
            })
          : conservativeRequestInputTokenUpperBound(
              built.body,
              request.messages.length,
            );
      if (
        inputTokenUpperBound > this.#limits.maxInputTokens ||
        inputTokenUpperBound +
          request.maxOutputTokens +
          this.#limits.reserveTokens >
          this.#limits.contextWindowTokens
      ) {
        throw new ApiModelProviderError("REQUEST_TOO_LARGE");
      }

      try {
        await awaitWithSignal(
          Promise.resolve().then(() => options.beforeRequest?.()),
          timed.signal,
        );
      } catch (error) {
        if (timed.signal.aborted) throw cancellationError(timed);
        if (error instanceof ApiModelProviderError) throw error;
        throw new ApiModelProviderError("NETWORK_ERROR");
      }
      if (timed.signal.aborted) throw cancellationError(timed);
      try {
        options.onRequestStart?.();
      } catch (error) {
        if (error instanceof ApiModelProviderError) throw error;
        throw new ApiModelProviderError("NETWORK_ERROR");
      }

      let response: Response;
      try {
        response = await awaitWithSignal(
          this.#fetch(built.url, {
            method: "POST",
            redirect: "error",
            signal: timed.signal,
            headers: built.headers,
            body: built.body,
          }),
          timed.signal,
        );
      } catch {
        if (timed.signal.aborted) throw cancellationError(timed);
        throw new ApiModelProviderError("NETWORK_ERROR");
      }
      if (timed.signal.aborted) throw cancellationError(timed);

      if (!response.ok) {
        try {
          await readBoundedResponseBody(
            response,
            this.#limits.maxErrorResponseBytes,
            timed.signal,
          );
        } catch (error) {
          throw responseReadError(error, timed);
        }
        throw new ApiModelProviderError("HTTP_ERROR", response.status);
      }

      let bytes: Uint8Array;
      try {
        bytes = await readBoundedResponseBody(
          response,
          this.#limits.maxResponseBytes,
          timed.signal,
        );
      } catch (error) {
        throw responseReadError(error, timed);
      }
      if (timed.signal.aborted) throw cancellationError(timed);
      if (stream) {
        return normalizeStreamResponse(
          this.provider,
          request.model,
          new TextDecoder().decode(bytes),
        );
      }
      return normalizeJsonResponse(
        this.provider,
        request.model,
        parseJson(bytes),
      );
    } finally {
      timed.dispose();
    }
  }
}

export function apiModelProviderFromEnvironment(
  provider: ApiModelProviderId,
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<ApiModelProviderOptions, "allowedModels"> = {},
): ApiModelProvider | null {
  const names = ENVIRONMENT_NAMES[provider];
  const status = apiModelProviderStatusFromEnvironment(provider, env);
  const rawKey = environmentValue(env, names.apiKey);
  if (!rawKey && provider !== "vllm_local") return null;
  if (status.configurationError) {
    throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  return new ApiModelProvider(provider, rawKey ?? "", {
    ...options,
    allowedModels: status.allowedModels,
    ...(provider === "vllm_local" &&
    environmentValue(env, "PROMPTLAB_VLLM_BASE_URL")
      ? { baseUrl: environmentValue(env, "PROMPTLAB_VLLM_BASE_URL")! }
      : {}),
  });
}
