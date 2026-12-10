import {
  ChatCompletionRequestSchema,
  ProviderCompletionSchema,
  type ChatCompletionRequestInput,
  type ProviderCompletion,
} from "@promptlab/contracts";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import {
  BoundedResponseReadError,
  cancelReaderBounded,
  enforceResponseContentLengthLimit,
  readBoundedResponseBody,
  readWithAbort,
} from "./bounded-response.js";
import {
  acquireCampusSharedAdmission,
  CampusSharedAdmissionError,
} from "./campus-shared-admission.js";
import {
  campusRequestTelemetry,
  campusTokenAccountingConfigurationFromEnvironment,
  disabledCampusTokenAccountingMeasurement,
  measureCampusRequestTokenAccounting,
  type CampusRequestTelemetry,
  type CampusTokenAccountingConfig,
  type CampusTokenAccountingMeasurement,
} from "./campus-token-accounting.js";

export const CAMPUS_CHAT_COMPLETIONS_ENDPOINT =
  "https://senopati.lab-alpro.com/llm-gateway/v1/chat/completions" as const;

export const DEFAULT_CAMPUS_OPTIMIZER_TIMEOUT_MS = 150_000;
export const MAX_CAMPUS_OPTIMIZER_TIMEOUT_MS = 150_000;

export function campusOptimizerTimeoutMsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_CAMPUS_OPTIMIZER_TIMEOUT_MS;

  const timeoutMs = Number(raw);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1_000 ||
    timeoutMs > MAX_CAMPUS_OPTIMIZER_TIMEOUT_MS
  ) {
    throw new Error("CAMPUS_OPTIMIZER_TIMEOUT_INVALID");
  }
  return timeoutMs;
}

export interface CampusProviderLimits {
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly maxErrorResponseBytes: number;
  readonly maxConcurrentRequests: number;
  readonly maxQueuedRequests: number;
  readonly qwenContextWindowTokens: number;
  readonly qwenInputTokenBudget: number;
  readonly qwenOutputTokenBudget: number;
  readonly qwenReserveTokens: number;
}

export const DEFAULT_CAMPUS_PROVIDER_LIMITS: CampusProviderLimits = {
  maxRequestBytes: 2 * 1024 * 1024,
  maxResponseBytes: 2 * 1024 * 1024,
  maxErrorResponseBytes: 64 * 1024,
  maxConcurrentRequests: 1,
  maxQueuedRequests: 4,
  qwenContextWindowTokens: 16_384,
  qwenInputTokenBudget: 12_288,
  qwenOutputTokenBudget: 8_000,
  qwenReserveTokens: 1_024,
};

const MAX_CAMPUS_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_CAMPUS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CAMPUS_ERROR_RESPONSE_BYTES = 1024 * 1024;
const MAX_CAMPUS_CONCURRENT_REQUESTS = 4;
const MAX_CAMPUS_QUEUED_REQUESTS = 16;
const MAX_CAMPUS_CONTEXT_WINDOW_TOKENS = 131_072;
const MAX_CAMPUS_OUTPUT_TOKEN_BUDGET = 8_000;
const CAMPUS_PROMPT_FRAMING_TOKENS = 128;
const CAMPUS_MESSAGE_FRAMING_TOKENS = 16;

function parsePositiveEnvironmentLimit(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number,
  allowZero = false,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < (allowZero ? 0 : 1) ||
    value > maximum
  ) {
    throw new Error(`${name}_INVALID`);
  }
  return value;
}

function validateCampusProviderLimits(
  candidate: CampusProviderLimits,
): CampusProviderLimits {
  const entries = Object.entries(candidate) as [
    keyof CampusProviderLimits,
    number,
  ][];
  if (
    entries.some(
      ([key, value]) =>
        !Number.isSafeInteger(value) ||
        value < (key === "maxQueuedRequests" ? 0 : 1),
    ) ||
    candidate.maxRequestBytes > MAX_CAMPUS_REQUEST_BYTES ||
    candidate.maxResponseBytes > MAX_CAMPUS_RESPONSE_BYTES ||
    candidate.maxErrorResponseBytes > MAX_CAMPUS_ERROR_RESPONSE_BYTES ||
    candidate.maxConcurrentRequests > MAX_CAMPUS_CONCURRENT_REQUESTS ||
    candidate.maxQueuedRequests > MAX_CAMPUS_QUEUED_REQUESTS ||
    candidate.qwenContextWindowTokens > MAX_CAMPUS_CONTEXT_WINDOW_TOKENS ||
    candidate.qwenInputTokenBudget > candidate.qwenContextWindowTokens ||
    candidate.qwenOutputTokenBudget > MAX_CAMPUS_OUTPUT_TOKEN_BUDGET ||
    candidate.qwenReserveTokens > candidate.qwenContextWindowTokens ||
    candidate.maxErrorResponseBytes > candidate.maxResponseBytes
  ) {
    throw new Error("CAMPUS_PROVIDER_LIMITS_INVALID");
  }
  return candidate;
}

function campusProviderLimitsWithOverrides(
  overrides: Partial<CampusProviderLimits>,
): CampusProviderLimits {
  const merged: CampusProviderLimits = {
    ...DEFAULT_CAMPUS_PROVIDER_LIMITS,
    ...overrides,
    ...(overrides.maxResponseBytes !== undefined &&
    overrides.maxErrorResponseBytes === undefined
      ? {
          maxErrorResponseBytes: Math.min(
            DEFAULT_CAMPUS_PROVIDER_LIMITS.maxErrorResponseBytes,
            overrides.maxResponseBytes,
          ),
        }
      : {}),
  };
  return validateCampusProviderLimits(merged);
}

export function campusProviderLimitsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CampusProviderLimits {
  const defaults = DEFAULT_CAMPUS_PROVIDER_LIMITS;
  const maxResponseBytes = parsePositiveEnvironmentLimit(
    env,
    "PROMPTLAB_CAMPUS_MAX_RESPONSE_BYTES",
    defaults.maxResponseBytes,
    MAX_CAMPUS_RESPONSE_BYTES,
  );
  return validateCampusProviderLimits({
    maxRequestBytes: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_MAX_REQUEST_BYTES",
      defaults.maxRequestBytes,
      MAX_CAMPUS_REQUEST_BYTES,
    ),
    maxResponseBytes,
    maxErrorResponseBytes: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_MAX_ERROR_RESPONSE_BYTES",
      Math.min(defaults.maxErrorResponseBytes, maxResponseBytes),
      MAX_CAMPUS_ERROR_RESPONSE_BYTES,
    ),
    maxConcurrentRequests: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_MAX_CONCURRENT_REQUESTS",
      defaults.maxConcurrentRequests,
      MAX_CAMPUS_CONCURRENT_REQUESTS,
    ),
    maxQueuedRequests: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_MAX_QUEUED_REQUESTS",
      defaults.maxQueuedRequests,
      MAX_CAMPUS_QUEUED_REQUESTS,
      true,
    ),
    qwenContextWindowTokens: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_QWEN_CONTEXT_WINDOW_TOKENS",
      defaults.qwenContextWindowTokens,
      MAX_CAMPUS_CONTEXT_WINDOW_TOKENS,
    ),
    qwenInputTokenBudget: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_QWEN_INPUT_TOKEN_BUDGET",
      defaults.qwenInputTokenBudget,
      MAX_CAMPUS_CONTEXT_WINDOW_TOKENS,
    ),
    qwenOutputTokenBudget: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_QWEN_OUTPUT_TOKEN_BUDGET",
      defaults.qwenOutputTokenBudget,
      MAX_CAMPUS_OUTPUT_TOKEN_BUDGET,
    ),
    qwenReserveTokens: parsePositiveEnvironmentLimit(
      env,
      "PROMPTLAB_CAMPUS_QWEN_RESERVE_TOKENS",
      defaults.qwenReserveTokens,
      MAX_CAMPUS_CONTEXT_WINDOW_TOKENS,
    ),
  });
}

/** Conservative UTF-8-byte prompt token upper bound plus fixed and per-message framing. */
export function estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
  messages: readonly { readonly role: string; readonly content: string }[],
  requestFraming: Readonly<Record<string, unknown>> = {},
): number {
  return (
    serializedMessagesUtf8ByteUpperBound(messages, requestFraming) +
    CAMPUS_PROMPT_FRAMING_TOKENS +
    CAMPUS_MESSAGE_FRAMING_TOKENS * messages.length
  );
}

function jsonStringUtf8ByteUpperBound(value: string): number {
  let byteLength = 2;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (
      codeUnit === 0x22 ||
      codeUnit === 0x5c ||
      codeUnit === 0x08 ||
      codeUnit === 0x09 ||
      codeUnit === 0x0a ||
      codeUnit === 0x0c ||
      codeUnit === 0x0d
    ) {
      byteLength += 2;
    } else if (codeUnit < 0x20) {
      byteLength += 6;
    } else if (codeUnit === 0x2028 || codeUnit === 0x2029) {
      byteLength += 6;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        byteLength += 4;
        index += 1;
      } else {
        byteLength += 6;
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      byteLength += 6;
    } else if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else {
      byteLength += 3;
    }
  }
  return byteLength;
}

function serializedMessagesUtf8ByteUpperBound(
  messages: readonly { readonly role: string; readonly content: string }[],
  requestFraming: Readonly<Record<string, unknown>>,
): number {
  const emptyMessageShells = messages.map(({ role }) => ({
    role,
    content: "",
  }));
  const skeleton =
    JSON.stringify({ ...requestFraming, messages: emptyMessageShells }) ?? "{}";
  let byteLength = new TextEncoder().encode(skeleton).byteLength;
  for (const message of messages) {
    byteLength += jsonStringUtf8ByteUpperBound(message.content) - 2;
  }
  return byteLength;
}

const CampusResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(
    z.object({
      message: z.object({
        content: z
          .union([z.string(), z.array(z.unknown())])
          .nullable()
          .optional(),
        tool_calls: z
          .array(
            z.object({
              type: z.string().optional(),
              function: z.object({
                name: z.string(),
                arguments: z.string(),
              }),
            }),
          )
          .optional(),
      }),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
      prompt_tokens_details: z
        .object({ cached_tokens: z.number().int().nonnegative().optional() })
        .optional(),
      completion_tokens_details: z
        .object({
          cache_write_tokens: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
});

const CampusStreamChunkSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(
    z.object({
      delta: z.object({
        content: z.string().nullable().optional(),
      }),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
  usage: CampusResponseSchema.shape.usage,
});

type CampusUsage = z.infer<typeof CampusResponseSchema>["usage"];

function mapCampusCompletion(input: {
  requestedModel: string;
  responseModel: string | null;
  responseId: string | null;
  text: string;
  usage: CampusUsage;
}): ProviderCompletion {
  const now = new Date().toISOString();
  const cacheRead = input.usage?.prompt_tokens_details?.cached_tokens;
  const cacheWrite = input.usage?.completion_tokens_details?.cache_write_tokens;
  const usagePresent =
    input.usage?.prompt_tokens !== undefined &&
    input.usage.completion_tokens !== undefined;
  return ProviderCompletionSchema.parse({
    provider: "campus_gateway",
    requestedModel: input.requestedModel,
    responseModel: input.responseModel,
    responseId: input.responseId,
    text: input.text,
    observedAt: now,
    usage: {
      inputTokens:
        input.usage?.prompt_tokens === undefined
          ? {
              status: "unknown",
              value: null,
              reason: "Gateway tidak melaporkan prompt_tokens",
            }
          : {
              status: "reported",
              value: input.usage.prompt_tokens,
              observedAt: now,
              method: "OpenAI-compatible usage.prompt_tokens",
            },
      outputTokens:
        input.usage?.completion_tokens === undefined
          ? {
              status: "unknown",
              value: null,
              reason: "Gateway tidak melaporkan completion_tokens",
            }
          : {
              status: "reported",
              value: input.usage.completion_tokens,
              observedAt: now,
              method: "OpenAI-compatible usage.completion_tokens",
            },
      cacheReadTokens:
        cacheRead === undefined
          ? {
              status: "unknown",
              value: null,
              reason: "Gateway tidak melaporkan cache read tokens",
            }
          : {
              status: "reported",
              value: cacheRead,
              observedAt: now,
              method: "usage.prompt_tokens_details.cached_tokens",
            },
      cacheWriteTokens:
        cacheWrite === undefined
          ? {
              status: "unknown",
              value: null,
              reason: "Gateway tidak melaporkan cache write tokens",
            }
          : {
              status: "reported",
              value: cacheWrite,
              observedAt: now,
              method: "usage.completion_tokens_details.cache_write_tokens",
            },
      completeness: usagePresent
        ? cacheRead === undefined || cacheWrite === undefined
          ? "partial"
          : "complete"
        : "unknown",
      responseId: input.responseId,
      mapperVersion: "campus-openai-compatible-v1",
    },
  });
}

const CAPABILITY_OUTPUT_SCHEMA = {
  type: "json_schema",
  json_schema: {
    name: "promptlab_capability_probe",
    strict: true,
    schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    },
  },
} as const;

export interface CampusCapabilityStreamResult {
  text: string;
  responseModel: string | null;
  textDeltaObserved: boolean;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

export interface CampusRequestDiagnostics {
  phase: "request_headers" | "response_headers" | "response_body";
  elapsedMs: number;
  responseStatus?: number;
  transportCode?: CampusTransportErrorCode;
  responseHeadersMs?: number;
  firstChunkMs?: number | null;
  finishReasonSeen?: boolean;
  doneMarkerSeen?: boolean;
  outputTruncated?: boolean;
  outputEmpty?: boolean;
}

type CampusTransportErrorCode =
  | "ECONNRESET"
  | "ECONNREFUSED"
  | "ENOTFOUND"
  | "EAI_AGAIN"
  | "ETIMEDOUT"
  | "UND_ERR_CONNECT_TIMEOUT"
  | "UND_ERR_HEADERS_TIMEOUT"
  | "UND_ERR_SOCKET"
  | "OTHER";

const campusTransportErrorCodes = new Set<CampusTransportErrorCode>([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export interface CampusProviderConfig {
  readonly apiKey: string;
  readonly timeoutMs?: number;
  /** Disable model reasoning when the caller needs a short structured response. */
  readonly disableThinking?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly limits?: Partial<CampusProviderLimits>;
  /** Shared single-host admission directory. Omitted values derive from environment. */
  readonly admissionDirectory?: string;
  /** Optional local tokenizer diagnostics; required mode adds a fail-closed token gate. */
  readonly tokenAccounting?: CampusTokenAccountingConfig;
}

export interface CampusRequestOptions {
  readonly signal?: AbortSignal;
  /** Rechecks request-specific egress scope after admission and before fetch. */
  readonly beforeRequest?: () => void | Promise<void>;
  /** Marks request dispatch after the egress check and final abort check. */
  readonly onRequestStart?: () => void;
  /** Receives bounded metadata only; prompts, sources, keys, and response text are omitted. */
  readonly onTelemetry?: (event: CampusRequestTelemetry) => void;
}

export interface CampusEnvironmentConfiguration {
  readonly apiKey: string;
  readonly requestedModel: string;
  readonly timeoutMs: number;
  readonly limits: CampusProviderLimits;
  readonly admissionDirectory?: string;
}

export function campusAdmissionDirectoryFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.PROMPTLAB_CAMPUS_ADMISSION_DIR;
  if (explicit !== undefined) {
    const directory = explicit.trim();
    if (!directory) throw new Error("CAMPUS_ADMISSION_DIRECTORY_INVALID");
    return directory;
  }
  const ledgerPath = env.PROMPTLAB_PROVIDER_LEDGER_PATH?.trim();
  if (!ledgerPath) return null;
  return join(dirname(resolve(ledgerPath)), "campus-admission");
}

export class ProviderRequestError extends Error {
  constructor(
    readonly code:
      | "AUTH_REQUIRED"
      | "PROVIDER_HTTP_ERROR"
      | "PROVIDER_TRANSPORT_ERROR"
      | "PROVIDER_RESPONSE_INVALID"
      | "PROVIDER_REQUEST_LIMIT"
      | "PROVIDER_RESPONSE_TOO_LARGE"
      | "PROVIDER_CAPACITY_EXCEEDED"
      | "PROVIDER_TIMEOUT"
      | "PROVIDER_ABORTED",
    message: string,
    readonly retryable = false,
    readonly diagnostics?: CampusRequestDiagnostics,
  ) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

interface CampusAdmissionEntry {
  readonly maxConcurrentRequests: number;
  readonly signal: AbortSignal;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
}

/** Process-wide because callers commonly construct a provider per run. */
class CampusInferenceGate {
  private readonly activeLimits: number[] = [];
  private readonly queue: CampusAdmissionEntry[] = [];

  acquire(
    maxConcurrentRequests: number,
    maxQueuedRequests: number,
    signal: AbortSignal,
  ): Promise<() => void> {
    if (signal.aborted)
      return Promise.reject(new DOMException("Aborted", "AbortError"));

    const mustQueue =
      this.queue.length > 0 || !this.canStart(maxConcurrentRequests);
    if (
      mustQueue &&
      (this.queue.length >= maxQueuedRequests ||
        this.queue.length >= MAX_CAMPUS_QUEUED_REQUESTS)
    ) {
      return Promise.reject(
        new ProviderRequestError(
          "PROVIDER_CAPACITY_EXCEEDED",
          "Campus inference queue is full; retry after an active request finishes",
        ),
      );
    }

    return new Promise((resolve, reject) => {
      let entry: CampusAdmissionEntry;
      const onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        signal.removeEventListener("abort", onAbort);
        reject(new DOMException("Aborted", "AbortError"));
        this.drain();
      };
      entry = {
        maxConcurrentRequests,
        signal,
        resolve,
        reject,
        onAbort,
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const entry = this.queue[0]!;
      if (entry.signal.aborted) {
        this.queue.shift();
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.reject(new DOMException("Aborted", "AbortError"));
        continue;
      }
      if (!this.canStart(entry.maxConcurrentRequests)) return;
      this.queue.shift();
      entry.signal.removeEventListener("abort", entry.onAbort);
      this.activeLimits.push(entry.maxConcurrentRequests);
      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        const activeIndex = this.activeLimits.indexOf(
          entry.maxConcurrentRequests,
        );
        if (activeIndex >= 0) this.activeLimits.splice(activeIndex, 1);
        this.drain();
      });
    }
  }

  private canStart(maxConcurrentRequests: number): boolean {
    const activeLimit = Math.min(
      MAX_CAMPUS_CONCURRENT_REQUESTS,
      maxConcurrentRequests,
      ...this.activeLimits,
    );
    return this.activeLimits.length < activeLimit;
  }
}

const campusInferenceGate = new CampusInferenceGate();

interface SerializedCampusRequest {
  readonly body: string;
  readonly serializedUtf8Bytes: number;
  readonly conservativeUpperBoundTokens: number;
}

/** Calls only the authorized campus endpoint. It never retries or falls back. */
export class CampusChatProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  // Ollama native gateways honor `think`, newer OpenAI-compatible gateways
  // honor `reasoning_effort: "none"`. Send both so thinking stays off.
  private readonly thinkingOption: {
    readonly think?: false;
    readonly reasoning_effort?: "none";
  };
  private readonly limits: CampusProviderLimits;
  private readonly admissionDirectory: string | undefined;
  private readonly tokenAccounting: CampusTokenAccountingConfig;

  constructor(private readonly config: CampusProviderConfig) {
    if (!config.apiKey.trim()) {
      throw new ProviderRequestError(
        "AUTH_REQUIRED",
        "Campus gateway credential is not configured",
      );
    }
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > MAX_CAMPUS_OPTIMIZER_TIMEOUT_MS
    ) {
      throw new Error("CAMPUS_OPTIMIZER_TIMEOUT_INVALID");
    }
    this.thinkingOption = config.disableThinking
      ? { think: false, reasoning_effort: "none" }
      : {};
    this.limits = config.limits
      ? campusProviderLimitsWithOverrides(config.limits)
      : campusProviderLimitsFromEnvironment();
    this.admissionDirectory =
      config.admissionDirectory ??
      campusAdmissionDirectoryFromEnvironment() ??
      undefined;
    this.tokenAccounting =
      config.tokenAccounting ??
      campusTokenAccountingConfigurationFromEnvironment();
    if (
      this.admissionDirectory !== undefined &&
      !this.admissionDirectory.trim()
    ) {
      throw new Error("CAMPUS_ADMISSION_DIRECTORY_INVALID");
    }
  }

  private serializeRequest(
    request: ReturnType<typeof ChatCompletionRequestSchema.parse>,
    extra: Readonly<Record<string, unknown>>,
  ): SerializedCampusRequest {
    const requestFraming = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      ...extra,
      ...this.thinkingOption,
    };
    const inputUpperBound = estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
      request.messages,
      requestFraming,
    );
    if (isQwen3FourteenB(request.model)) {
      if (inputUpperBound > this.limits.qwenInputTokenBudget) {
        throw new ProviderRequestError(
          "PROVIDER_REQUEST_LIMIT",
          `Campus Qwen 3 14B prompt exceeds the configured UTF-8 upper-bound input budget (${this.limits.qwenInputTokenBudget} tokens). Shorten or reduce retrieved context and retry.`,
        );
      }
      if (request.maxOutputTokens > this.limits.qwenOutputTokenBudget) {
        throw new ProviderRequestError(
          "PROVIDER_REQUEST_LIMIT",
          `Campus Qwen 3 14B output request exceeds the configured ${this.limits.qwenOutputTokenBudget}-token budget.`,
        );
      }
      if (
        inputUpperBound +
          request.maxOutputTokens +
          this.limits.qwenReserveTokens >
        this.limits.qwenContextWindowTokens
      ) {
        throw new ProviderRequestError(
          "PROVIDER_REQUEST_LIMIT",
          `Campus Qwen 3 14B prompt, requested output, and ${this.limits.qwenReserveTokens}-token reserve exceed the configured ${this.limits.qwenContextWindowTokens}-token context budget. Shorten or reduce retrieved context and retry.`,
        );
      }
    }

    const serializedRequestBytes = serializedMessagesUtf8ByteUpperBound(
      request.messages,
      requestFraming,
    );
    if (serializedRequestBytes > this.limits.maxRequestBytes) {
      throw new ProviderRequestError(
        "PROVIDER_REQUEST_LIMIT",
        `Campus request exceeds the configured ${this.limits.maxRequestBytes}-byte body limit.`,
      );
    }
    const body = JSON.stringify({
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxOutputTokens,
      ...extra,
      ...this.thinkingOption,
    });
    return {
      body,
      serializedUtf8Bytes: new TextEncoder().encode(body).byteLength,
      conservativeUpperBoundTokens: inputUpperBound,
    };
  }

  private async accountSerializedRequest(
    request: ReturnType<typeof ChatCompletionRequestSchema.parse>,
    serialized: SerializedCampusRequest,
    options: CampusRequestOptions,
    startedAt: number,
  ): Promise<CampusTokenAccountingMeasurement> {
    const tokenAccounting = await measureCampusRequestTokenAccounting({
      body: serialized.body,
      requestedModel: request.model,
      config: this.tokenAccounting,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (
      this.tokenAccounting.mode === "required" &&
      tokenAccounting.status !== "attested"
    ) {
      const error = new ProviderRequestError(
        "PROVIDER_REQUEST_LIMIT",
        "The required local Qwen tokenizer or gateway template attestation is unavailable",
      );
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "failed",
        elapsedMs(startedAt),
        undefined,
        undefined,
        error.code,
      );
      throw error;
    }

    if (
      tokenAccounting.status === "attested" &&
      isQwen3FourteenB(request.model)
    ) {
      const exactPromptTokens = tokenAccounting.renderedPromptTokens;
      if (
        exactPromptTokens === null ||
        exactPromptTokens > this.limits.qwenInputTokenBudget ||
        exactPromptTokens +
          request.maxOutputTokens +
          this.limits.qwenReserveTokens >
          this.limits.qwenContextWindowTokens
      ) {
        const error = new ProviderRequestError(
          "PROVIDER_REQUEST_LIMIT",
          "Campus Qwen 3 14B tokenizer count exceeds the configured input or context budget",
        );
        this.reportTelemetry(
          options,
          request,
          serialized,
          tokenAccounting,
          "failed",
          elapsedMs(startedAt),
          undefined,
          undefined,
          error.code,
        );
        throw error;
      }
    }
    return tokenAccounting;
  }

  private reportTelemetry(
    options: CampusRequestOptions,
    request: ReturnType<typeof ChatCompletionRequestSchema.parse>,
    serialized: SerializedCampusRequest,
    tokenAccounting: CampusTokenAccountingMeasurement,
    outcome: "succeeded" | "failed",
    latencyMs: number,
    reportedInputTokens?: number,
    reportedOutputTokens?: number,
    failureCode?: string,
  ): void {
    if (!options.onTelemetry) return;
    const event = campusRequestTelemetry({
      requestedModel: request.model,
      outcome,
      ...(failureCode ? { failureCode } : {}),
      serializedUtf8Bytes: serialized.serializedUtf8Bytes,
      conservativeUpperBoundTokens: serialized.conservativeUpperBoundTokens,
      tokenAccounting,
      ...(reportedInputTokens !== undefined ? { reportedInputTokens } : {}),
      ...(reportedOutputTokens !== undefined ? { reportedOutputTokens } : {}),
      latencyMs,
    });
    try {
      options.onTelemetry(event);
    } catch {
      // Optional diagnostics must not change provider behavior.
    }
  }

  private async acquireInferenceSlot(
    callerSignal: AbortSignal | undefined,
    requestStartedAt: number,
  ): Promise<{ signal: AbortSignal; release: () => void }> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;
    let releaseLocal: (() => void) | undefined;
    try {
      releaseLocal = await campusInferenceGate.acquire(
        this.limits.maxConcurrentRequests,
        this.limits.maxQueuedRequests,
        signal,
      );
      const releaseShared = this.admissionDirectory
        ? await acquireCampusSharedAdmission(
            this.admissionDirectory,
            this.timeoutMs,
            signal,
          )
        : () => undefined;
      let released = false;
      return {
        signal,
        release: () => {
          if (released) return;
          released = true;
          try {
            releaseShared();
          } catch {
            throw new ProviderRequestError(
              "PROVIDER_CAPACITY_EXCEEDED",
              "Campus shared admission could not be released safely; check the configured shared storage.",
              false,
              {
                phase: "response_body",
                elapsedMs: elapsedMs(requestStartedAt),
              },
            );
          } finally {
            releaseLocal?.();
          }
        },
      };
    } catch (error) {
      releaseLocal?.();
      const diagnostics: CampusRequestDiagnostics = {
        phase: "request_headers",
        elapsedMs: elapsedMs(requestStartedAt),
      };
      if (error instanceof CampusSharedAdmissionError) {
        throw new ProviderRequestError(
          "PROVIDER_CAPACITY_EXCEEDED",
          "Campus shared admission is unavailable; check the configured shared storage and retry.",
          false,
          diagnostics,
        );
      }
      if (error instanceof ProviderRequestError) {
        throw new ProviderRequestError(
          error.code,
          error.message,
          error.retryable,
          diagnostics,
        );
      }
      throw requestFailure(callerSignal, signal, diagnostics);
    }
  }

  private async runRequestHooks(
    options: CampusRequestOptions,
    callerSignal: AbortSignal | undefined,
    signal: AbortSignal,
    requestStartedAt: number,
    checkAbortWithoutHooks = false,
  ): Promise<void> {
    if (
      !options.beforeRequest &&
      !options.onRequestStart &&
      !checkAbortWithoutHooks
    ) {
      return;
    }
    const diagnostics = (): CampusRequestDiagnostics => ({
      phase: "request_headers",
      elapsedMs: elapsedMs(requestStartedAt),
    });
    if (signal.aborted) {
      throw requestFailure(callerSignal, signal, diagnostics());
    }
    if (options.beforeRequest) {
      const egressCheck = Promise.resolve().then(options.beforeRequest);
      let onAbort: (() => void) | undefined;
      const abortCheck = new Promise<never>((_resolve, reject) => {
        onAbort = () =>
          reject(requestFailure(callerSignal, signal, diagnostics()));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      try {
        await Promise.race([egressCheck, abortCheck]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
    if (signal.aborted) {
      throw requestFailure(callerSignal, signal, diagnostics());
    }
    options.onRequestStart?.();
  }

  async complete(
    rawRequest: ChatCompletionRequestInput,
    options: CampusRequestOptions = {},
  ): Promise<ProviderCompletion> {
    const request = ChatCompletionRequestSchema.parse(rawRequest);
    const serialized = this.serializeRequest(request, { stream: false });
    const body = serialized.body;
    const requestStartedAt = performance.now();
    const tokenAccounting =
      this.tokenAccounting.mode === "off"
        ? disabledCampusTokenAccountingMeasurement()
        : await this.accountSerializedRequest(
            request,
            serialized,
            options,
            requestStartedAt,
          );
    const { signal, release } = await this.acquireInferenceSlot(
      options.signal,
      requestStartedAt,
    );
    try {
      await this.runRequestHooks(
        options,
        options.signal,
        signal,
        requestStartedAt,
      );
      let response: Response;
      try {
        response = await this.fetchImpl(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body,
        });
      } catch (error) {
        throw requestFailure(options.signal, signal, {
          phase: "request_headers",
          elapsedMs: elapsedMs(requestStartedAt),
          transportCode: safeTransportErrorCode(error),
        });
      }

      const responseHeadersMs = elapsedMs(requestStartedAt);
      const responseDiagnostics: CampusRequestDiagnostics = {
        phase: "response_body",
        elapsedMs: responseHeadersMs,
        responseStatus: response.status,
        responseHeadersMs,
      };
      if (!response.ok) {
        await readBoundedResponseBytes(
          response,
          this.limits.maxErrorResponseBytes,
          options.signal,
          signal,
          requestStartedAt,
          responseDiagnostics,
        );
        throw httpFailure(response.status, {
          ...responseDiagnostics,
          elapsedMs: elapsedMs(requestStartedAt),
        });
      }

      let json: unknown;
      try {
        const bytes = await readBoundedResponseBytes(
          response,
          this.limits.maxResponseBytes,
          options.signal,
          signal,
          requestStartedAt,
          responseDiagnostics,
        );
        json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      } catch (error) {
        if (error instanceof ProviderRequestError) throw error;
        const diagnostics = {
          ...responseDiagnostics,
          elapsedMs: elapsedMs(requestStartedAt),
        };
        if (options.signal?.aborted || signal.aborted) {
          throw requestFailure(options.signal, signal, diagnostics);
        }
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned invalid JSON",
          false,
          diagnostics,
        );
      }

      const parsed = CampusResponseSchema.safeParse(json);
      const choice = parsed.success ? parsed.data.choices[0] : undefined;
      const content = choice?.message.content;
      const completedDiagnostics = {
        ...responseDiagnostics,
        elapsedMs: elapsedMs(requestStartedAt),
      };
      if (!parsed.success || typeof content !== "string") {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway response did not match the expected chat completion shape",
          false,
          completedDiagnostics,
        );
      }
      if (choice?.finish_reason === "length") {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway response was truncated at the output token limit",
          false,
          { ...completedDiagnostics, outputTruncated: true },
        );
      }
      if (!content.trim()) {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned no visible response text",
          false,
          { ...completedDiagnostics, outputEmpty: true },
        );
      }

      const completion = mapCampusCompletion({
        requestedModel: request.model,
        responseModel: parsed.data.model ?? null,
        responseId: parsed.data.id ?? null,
        text: content,
        usage: parsed.data.usage,
      });
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "succeeded",
        elapsedMs(requestStartedAt),
        parsed.data.usage?.prompt_tokens,
        parsed.data.usage?.completion_tokens,
      );
      return completion;
    } catch (error) {
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "failed",
        elapsedMs(requestStartedAt),
        undefined,
        undefined,
        error instanceof ProviderRequestError ? error.code : "PROVIDER_ERROR",
      );
      throw error;
    } finally {
      release();
    }
  }

  /** Streams structured optimizer output so the gateway proxy does not time out while inference runs. */
  async completeStreaming(
    rawRequest: ChatCompletionRequestInput,
    options: CampusRequestOptions = {},
  ): Promise<ProviderCompletion> {
    const request = ChatCompletionRequestSchema.parse(rawRequest);
    const serialized = this.serializeRequest(request, {
      stream: true,
      stream_options: { include_usage: true },
    });
    const body = serialized.body;
    const requestStartedAt = performance.now();
    const tokenAccounting =
      this.tokenAccounting.mode === "off"
        ? disabledCampusTokenAccountingMeasurement()
        : await this.accountSerializedRequest(
            request,
            serialized,
            options,
            requestStartedAt,
          );
    const { signal, release } = await this.acquireInferenceSlot(
      options.signal,
      requestStartedAt,
    );
    const observedUsage: { current: CampusUsage } = { current: undefined };
    try {
      await this.runRequestHooks(
        options,
        options.signal,
        signal,
        requestStartedAt,
        true,
      );
      let response: Response;
      try {
        response = await this.fetchImpl(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body,
        });
      } catch (error) {
        throw requestFailure(options.signal, signal, {
          phase: "request_headers",
          elapsedMs: elapsedMs(requestStartedAt),
          transportCode: safeTransportErrorCode(error),
        });
      }

      const responseHeadersMs = elapsedMs(requestStartedAt);
      const diagnostics: CampusRequestDiagnostics = {
        phase: "response_body",
        elapsedMs: responseHeadersMs,
        responseStatus: response.status,
        responseHeadersMs,
        firstChunkMs: null,
        finishReasonSeen: false,
        doneMarkerSeen: false,
      };
      if (!response.ok) {
        await readBoundedResponseBytes(
          response,
          this.limits.maxErrorResponseBytes,
          options.signal,
          signal,
          requestStartedAt,
          diagnostics,
        );
        throw httpFailure(response.status, {
          ...diagnostics,
          elapsedMs: elapsedMs(requestStartedAt),
        });
      }
      if (!response.body) {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned no streaming response body",
          false,
          diagnostics,
        );
      }
      await enforceDeclaredResponseSize(
        response,
        this.limits.maxResponseBytes,
        {
          ...diagnostics,
          elapsedMs: elapsedMs(requestStartedAt),
        },
      );

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let text = "";
      let responseId: string | null = null;
      let responseModel: string | null = null;
      let finishReason: string | null = null;
      const consumeLine = (rawLine: string): boolean => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.startsWith("data:")) return false;
        const payload = line.slice(5).trimStart();
        if (payload === "[DONE]") {
          diagnostics.doneMarkerSeen = true;
          return true;
        }
        if (!payload) return false;

        let value: unknown;
        try {
          value = JSON.parse(payload) as unknown;
        } catch {
          throw new ProviderRequestError(
            "PROVIDER_RESPONSE_INVALID",
            "Campus gateway returned an invalid streaming event",
          );
        }
        const parsed = CampusStreamChunkSchema.safeParse(value);
        if (!parsed.success) {
          throw new ProviderRequestError(
            "PROVIDER_RESPONSE_INVALID",
            "Campus gateway returned an unknown streaming event shape",
          );
        }

        responseId ??= parsed.data.id ?? null;
        responseModel ??= parsed.data.model ?? null;
        observedUsage.current = parsed.data.usage ?? observedUsage.current;
        const choice = parsed.data.choices[0];
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
          diagnostics.finishReasonSeen = true;
        }
        const delta = choice?.delta.content;
        if (typeof delta === "string") text += delta;
        return false;
      };

      let totalResponseBytes = 0;
      let streamEnded = false;
      try {
        let done = false;
        while (!done) {
          const { value, done: streamDone } = await readWithAbort(
            reader,
            signal,
          );
          if (streamDone) streamEnded = true;
          if (value && value.byteLength > 0) {
            totalResponseBytes += value.byteLength;
            if (totalResponseBytes > this.limits.maxResponseBytes) {
              throw campusResponseTooLarge(this.limits.maxResponseBytes, {
                ...diagnostics,
                elapsedMs: elapsedMs(requestStartedAt),
              });
            }
            if (diagnostics.firstChunkMs === null) {
              diagnostics.firstChunkMs = elapsedMs(requestStartedAt);
            }
          }
          buffer += decoder.decode(value, { stream: !streamDone });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (consumeLine(line)) {
              done = true;
              break;
            }
          }
          if (streamDone) {
            if (buffer && consumeLine(buffer)) done = true;
            break;
          }
        }
      } catch (error) {
        diagnostics.elapsedMs = elapsedMs(requestStartedAt);
        if (error instanceof ProviderRequestError) {
          throw new ProviderRequestError(
            error.code,
            error.message,
            error.retryable,
            diagnostics,
          );
        }
        throw requestFailure(options.signal, signal, {
          ...diagnostics,
          transportCode: safeTransportErrorCode(error),
        });
      } finally {
        if (!streamEnded) await cancelReaderBounded(reader);
        try {
          reader.releaseLock();
        } catch {
          // A timed out stream read may remain pending after bounded cancellation.
        }
      }

      diagnostics.elapsedMs = elapsedMs(requestStartedAt);
      if (!diagnostics.finishReasonSeen || !finishReason) {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway ended the stream before a finish reason was received",
          false,
          diagnostics,
        );
      }
      if (finishReason === "length") {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway response was truncated at the output token limit",
          false,
          { ...diagnostics, outputTruncated: true },
        );
      }
      if (!text.trim()) {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned no visible response text",
          false,
          { ...diagnostics, outputEmpty: true },
        );
      }

      const completion = mapCampusCompletion({
        requestedModel: request.model,
        responseModel,
        responseId,
        text,
        usage: observedUsage.current,
      });
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "succeeded",
        elapsedMs(requestStartedAt),
        (
          observedUsage.current as
            | {
                readonly prompt_tokens?: number;
                readonly completion_tokens?: number;
              }
            | undefined
        )?.prompt_tokens,
        (
          observedUsage.current as
            | {
                readonly prompt_tokens?: number;
                readonly completion_tokens?: number;
              }
            | undefined
        )?.completion_tokens,
      );
      return completion;
    } catch (error) {
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "failed",
        elapsedMs(requestStartedAt),
        observedUsage.current?.prompt_tokens,
        observedUsage.current?.completion_tokens,
        error instanceof ProviderRequestError ? error.code : "PROVIDER_ERROR",
      );
      throw error;
    } finally {
      release();
    }
  }

  /** Runs a bounded streaming JSON-schema probe and records no response text. */
  async streamCapabilityProbe(
    rawRequest: ChatCompletionRequestInput,
    options: CampusRequestOptions = {},
  ): Promise<CampusCapabilityStreamResult> {
    const request = ChatCompletionRequestSchema.parse(rawRequest);
    const serialized = this.serializeRequest(request, {
      stream: true,
      stream_options: { include_usage: true },
      response_format: CAPABILITY_OUTPUT_SCHEMA,
    });
    const requestStartedAt = performance.now();
    const tokenAccounting =
      this.tokenAccounting.mode === "off"
        ? disabledCampusTokenAccountingMeasurement()
        : await this.accountSerializedRequest(
            request,
            serialized,
            options,
            requestStartedAt,
          );
    const { signal, release } = await this.acquireInferenceSlot(
      options.signal,
      requestStartedAt,
    );
    try {
      const result = await this.streamCapabilityProbeAdmitted(
        request,
        serialized.body,
        options,
        signal,
        requestStartedAt,
      );
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "succeeded",
        elapsedMs(requestStartedAt),
        result.usage.inputTokens,
        result.usage.outputTokens,
      );
      return result;
    } catch (error) {
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "failed",
        elapsedMs(requestStartedAt),
        undefined,
        undefined,
        error instanceof ProviderRequestError ? error.code : "PROVIDER_ERROR",
      );
      throw error;
    } finally {
      release();
    }
  }

  private async streamCapabilityProbeAdmitted(
    request: ReturnType<typeof ChatCompletionRequestSchema.parse>,
    body: string,
    options: CampusRequestOptions,
    signal: AbortSignal,
    requestStartedAt: number,
  ): Promise<CampusCapabilityStreamResult> {
    const callerSignal = options.signal;
    await this.runRequestHooks(options, callerSignal, signal, requestStartedAt);
    let response: Response;
    let responseHeadersMs: number;
    try {
      response = await this.fetchImpl(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body,
      });
      responseHeadersMs = elapsedMs(requestStartedAt);
    } catch (error) {
      throw requestFailure(callerSignal, signal, {
        phase: "request_headers",
        elapsedMs: elapsedMs(requestStartedAt),
        transportCode: safeTransportErrorCode(error),
      });
    }
    const diagnostics: CampusRequestDiagnostics = {
      phase: "response_body",
      elapsedMs: responseHeadersMs,
      responseStatus: response.status,
      responseHeadersMs,
      firstChunkMs: null,
      finishReasonSeen: false,
      doneMarkerSeen: false,
    };
    if (!response.ok) {
      await readBoundedResponseBytes(
        response,
        this.limits.maxErrorResponseBytes,
        callerSignal,
        signal,
        requestStartedAt,
        diagnostics,
      );
      throw httpFailure(response.status, {
        ...diagnostics,
        elapsedMs: elapsedMs(requestStartedAt),
      });
    }
    if (!response.body) {
      throw new ProviderRequestError(
        "PROVIDER_RESPONSE_INVALID",
        "Campus gateway returned no streaming response body",
        false,
        diagnostics,
      );
    }
    await enforceDeclaredResponseSize(response, this.limits.maxResponseBytes, {
      ...diagnostics,
      elapsedMs: elapsedMs(requestStartedAt),
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const usage: CampusCapabilityStreamResult["usage"] = {};
    let text = "";
    let responseModel: string | null = null;
    let textDeltaObserved = false;
    let buffer = "";
    const consumeLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith("data:")) return false;
      const payload = line.slice(5).trimStart();
      if (payload === "[DONE]") {
        diagnostics.doneMarkerSeen = true;
        return true;
      }
      if (!payload) return false;
      let value: unknown;
      try {
        value = JSON.parse(payload) as unknown;
      } catch {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned an invalid streaming event",
        );
      }
      const parsed = CampusStreamChunkSchema.safeParse(value);
      if (!parsed.success) {
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned an unknown streaming event shape",
        );
      }
      responseModel ??= parsed.data.model ?? null;
      if (
        parsed.data.choices.some(
          (choice) =>
            choice.finish_reason !== undefined && choice.finish_reason !== null,
        )
      ) {
        diagnostics.finishReasonSeen = true;
      }
      const delta = parsed.data.choices[0]?.delta.content;
      if (typeof delta === "string" && delta.length > 0) {
        textDeltaObserved = true;
        text += delta;
      }
      const reportedUsage = parsed.data.usage;
      if (reportedUsage?.prompt_tokens !== undefined)
        usage.inputTokens = reportedUsage.prompt_tokens;
      if (reportedUsage?.completion_tokens !== undefined)
        usage.outputTokens = reportedUsage.completion_tokens;
      if (reportedUsage?.prompt_tokens_details?.cached_tokens !== undefined)
        usage.cacheReadTokens =
          reportedUsage.prompt_tokens_details.cached_tokens;
      if (
        reportedUsage?.completion_tokens_details?.cache_write_tokens !==
        undefined
      )
        usage.cacheWriteTokens =
          reportedUsage.completion_tokens_details.cache_write_tokens;
      return false;
    };

    let totalResponseBytes = 0;
    let streamEnded = false;
    try {
      let done = false;
      while (!done) {
        const { value, done: streamDone } = await readWithAbort(reader, signal);
        if (streamDone) streamEnded = true;
        if (value && value.byteLength > 0) {
          totalResponseBytes += value.byteLength;
          if (totalResponseBytes > this.limits.maxResponseBytes) {
            throw campusResponseTooLarge(this.limits.maxResponseBytes, {
              ...diagnostics,
              elapsedMs: elapsedMs(requestStartedAt),
            });
          }
          if (diagnostics.firstChunkMs === null) {
            diagnostics.firstChunkMs = elapsedMs(requestStartedAt);
          }
        }
        buffer += decoder.decode(value, { stream: !streamDone });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (consumeLine(line)) {
            done = true;
            break;
          }
        }
        if (streamDone) {
          if (buffer && consumeLine(buffer)) done = true;
          break;
        }
      }
    } catch (error) {
      diagnostics.elapsedMs = elapsedMs(requestStartedAt);
      if (error instanceof ProviderRequestError) {
        throw new ProviderRequestError(
          error.code,
          error.message,
          error.retryable,
          diagnostics,
        );
      }
      throw requestFailure(callerSignal, signal, {
        ...diagnostics,
        transportCode: safeTransportErrorCode(error),
      });
    } finally {
      if (!streamEnded) await cancelReaderBounded(reader);
      try {
        reader.releaseLock();
      } catch {
        // A timed out stream read may remain pending after bounded cancellation.
      }
    }

    return { text, responseModel, textDeltaObserved, usage };
  }

  /** Requests one forced function call; the function is observed, never run. */
  async probeToolCall(
    rawRequest: ChatCompletionRequestInput,
    options: CampusRequestOptions = {},
  ): Promise<boolean> {
    const request = ChatCompletionRequestSchema.parse(rawRequest);
    const serialized = this.serializeRequest(request, {
      stream: false,
      tools: [
        {
          type: "function",
          function: {
            name: "promptlab_capability_probe",
            description: "Return the fixed verification marker.",
            strict: true,
            parameters: {
              type: "object",
              properties: {
                confirmation: {
                  type: "string",
                  enum: ["PROMPTLAB TOOL CALL READY"],
                },
              },
              required: ["confirmation"],
              additionalProperties: false,
            },
          },
        },
      ],
      tool_choice: {
        type: "function",
        function: { name: "promptlab_capability_probe" },
      },
    });
    const requestStartedAt = performance.now();
    const tokenAccounting =
      this.tokenAccounting.mode === "off"
        ? disabledCampusTokenAccountingMeasurement()
        : await this.accountSerializedRequest(
            request,
            serialized,
            options,
            requestStartedAt,
          );
    const { signal, release } = await this.acquireInferenceSlot(
      options.signal,
      requestStartedAt,
    );
    try {
      await this.runRequestHooks(
        options,
        options.signal,
        signal,
        requestStartedAt,
      );
      let response: Response;
      try {
        response = await this.fetchImpl(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: serialized.body,
        });
      } catch (error) {
        throw requestFailure(options.signal, signal, {
          phase: "request_headers",
          elapsedMs: elapsedMs(requestStartedAt),
          transportCode: safeTransportErrorCode(error),
        });
      }
      const responseDiagnostics: CampusRequestDiagnostics = {
        phase: "response_body",
        elapsedMs: elapsedMs(requestStartedAt),
        responseStatus: response.status,
        responseHeadersMs: elapsedMs(requestStartedAt),
      };
      if (!response.ok) {
        await readBoundedResponseBytes(
          response,
          this.limits.maxErrorResponseBytes,
          options.signal,
          signal,
          requestStartedAt,
          responseDiagnostics,
        );
        throw httpFailure(response.status, {
          ...responseDiagnostics,
          elapsedMs: elapsedMs(requestStartedAt),
        });
      }

      let json: unknown;
      try {
        const bytes = await readBoundedResponseBytes(
          response,
          this.limits.maxResponseBytes,
          options.signal,
          signal,
          requestStartedAt,
          responseDiagnostics,
        );
        json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      } catch (error) {
        if (error instanceof ProviderRequestError) throw error;
        if (options.signal?.aborted || signal.aborted) {
          throw requestFailure(options.signal, signal, {
            ...responseDiagnostics,
            elapsedMs: elapsedMs(requestStartedAt),
          });
        }
        throw new ProviderRequestError(
          "PROVIDER_RESPONSE_INVALID",
          "Campus gateway returned invalid JSON",
          false,
          {
            ...responseDiagnostics,
            elapsedMs: elapsedMs(requestStartedAt),
          },
        );
      }
      const parsed = CampusResponseSchema.safeParse(json);
      const toolCalls = parsed.success
        ? (parsed.data.choices[0]?.message.tool_calls ?? [])
        : [];
      const matched = toolCalls.some((toolCall) => {
        if (toolCall.function.name !== "promptlab_capability_probe")
          return false;
        try {
          const args = JSON.parse(toolCall.function.arguments) as unknown;
          return (
            typeof args === "object" &&
            args !== null &&
            !Array.isArray(args) &&
            "confirmation" in args &&
            args.confirmation === "PROMPTLAB TOOL CALL READY"
          );
        } catch {
          return false;
        }
      });
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "succeeded",
        elapsedMs(requestStartedAt),
        parsed.success ? parsed.data.usage?.prompt_tokens : undefined,
        parsed.success ? parsed.data.usage?.completion_tokens : undefined,
      );
      return matched;
    } catch (error) {
      this.reportTelemetry(
        options,
        request,
        serialized,
        tokenAccounting,
        "failed",
        elapsedMs(requestStartedAt),
        undefined,
        undefined,
        error instanceof ProviderRequestError ? error.code : "PROVIDER_ERROR",
      );
      throw error;
    } finally {
      release();
    }
  }
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function safeTransportErrorCode(error: unknown): CampusTransportErrorCode {
  const cause =
    typeof error === "object" && error !== null && "cause" in error
      ? error.cause
      : error;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? cause.code
      : undefined;
  return typeof code === "string" &&
    campusTransportErrorCodes.has(code as CampusTransportErrorCode)
    ? (code as CampusTransportErrorCode)
    : "OTHER";
}

function requestFailure(
  callerSignal: AbortSignal | undefined,
  combinedSignal: AbortSignal,
  diagnostics?: CampusRequestDiagnostics,
): ProviderRequestError {
  if (callerSignal?.aborted) {
    return new ProviderRequestError(
      "PROVIDER_ABORTED",
      "Provider request was canceled",
      false,
      diagnostics,
    );
  }
  if (combinedSignal.aborted) {
    return new ProviderRequestError(
      "PROVIDER_TIMEOUT",
      "Provider request timed out",
      false,
      diagnostics,
    );
  }
  return new ProviderRequestError(
    "PROVIDER_TRANSPORT_ERROR",
    "Campus gateway transport failed before a usable response was received",
    false,
    diagnostics,
  );
}

function httpFailure(
  status: number,
  diagnostics?: CampusRequestDiagnostics,
): ProviderRequestError {
  return new ProviderRequestError(
    status === 401 || status === 403 ? "AUTH_REQUIRED" : "PROVIDER_HTTP_ERROR",
    `Campus gateway returned HTTP ${status}`,
    false,
    diagnostics,
  );
}

function isQwen3FourteenB(model: string): boolean {
  return (
    model.toLowerCase().includes("qwen3") &&
    /(^|[^a-z0-9])14b([^a-z0-9]|$)/i.test(model)
  );
}

function campusResponseTooLarge(
  maxBytes: number,
  diagnostics: CampusRequestDiagnostics,
): ProviderRequestError {
  return new ProviderRequestError(
    "PROVIDER_RESPONSE_TOO_LARGE",
    `Campus gateway response exceeded the configured ${maxBytes}-byte safety limit`,
    false,
    diagnostics,
  );
}

async function enforceDeclaredResponseSize(
  response: Response,
  maxBytes: number,
  diagnostics: CampusRequestDiagnostics,
): Promise<void> {
  try {
    await enforceResponseContentLengthLimit(response, maxBytes);
  } catch (error) {
    if (
      error instanceof BoundedResponseReadError &&
      error.reason === "too_large"
    ) {
      throw campusResponseTooLarge(maxBytes, diagnostics);
    }
    throw error;
  }
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  callerSignal: AbortSignal | undefined,
  signal: AbortSignal,
  requestStartedAt: number,
  initialDiagnostics: CampusRequestDiagnostics,
): Promise<Uint8Array> {
  const diagnostics = (): CampusRequestDiagnostics => ({
    ...initialDiagnostics,
    phase: "response_body",
    elapsedMs: elapsedMs(requestStartedAt),
  });
  try {
    return await readBoundedResponseBody(response, maxBytes, signal);
  } catch (error) {
    const bodyDiagnostics = diagnostics();
    if (error instanceof BoundedResponseReadError) {
      if (error.reason === "too_large") {
        throw campusResponseTooLarge(maxBytes, bodyDiagnostics);
      }
      if (error.reason === "aborted") {
        throw requestFailure(callerSignal, signal, bodyDiagnostics);
      }
    }
    if (signal.aborted) {
      throw requestFailure(callerSignal, signal, bodyDiagnostics);
    }
    throw new ProviderRequestError(
      "PROVIDER_TRANSPORT_ERROR",
      "Campus gateway response body could not be read safely",
      false,
      {
        ...bodyDiagnostics,
        transportCode: safeTransportErrorCode(error),
      },
    );
  }
}

export function campusProviderFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): { provider: CampusChatProvider; requestedModel: string } | null {
  const configuration = campusConfigurationFromEnvironment(env);
  if (!configuration) return null;
  const { requestedModel, ...providerConfig } = configuration;
  return {
    provider: new CampusChatProvider({
      ...providerConfig,
      tokenAccounting: campusTokenAccountingConfigurationFromEnvironment(env),
    }),
    requestedModel,
  };
}

export function campusConfigurationFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CampusEnvironmentConfiguration | null {
  const apiKey = env.PROMPTLAB_CAMPUS_API_KEY?.trim();
  const requestedModel = env.PROMPTLAB_CAMPUS_MODEL?.trim();
  if (!apiKey || !requestedModel) return null;
  const admissionDirectory = campusAdmissionDirectoryFromEnvironment(env);
  return {
    apiKey,
    requestedModel,
    timeoutMs: campusOptimizerTimeoutMsFromEnvironment(env),
    limits: campusProviderLimitsFromEnvironment(env),
    ...(admissionDirectory ? { admissionDirectory } : {}),
  };
}
