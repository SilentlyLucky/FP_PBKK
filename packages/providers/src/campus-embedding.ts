import { z } from "zod";

import {
  BoundedResponseReadError,
  readBoundedResponseBody,
} from "./bounded-response.js";
import { ProviderRequestError } from "./campus.js";

export const DEFAULT_CAMPUS_EMBEDDING_TIMEOUT_MS = 60_000;
export const MAX_CAMPUS_EMBEDDING_TIMEOUT_MS = 150_000;
export const CAMPUS_EMBEDDING_DIMENSIONS = 768;
export const DEFAULT_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES = 256 * 1024;
export const DEFAULT_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

const MAX_CAMPUS_EMBEDDING_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CAMPUS_EMBEDDING_ERROR_RESPONSE_BYTES = 1024 * 1024;

const EmbeddingResponseSchema = z.object({
  model: z.string().optional(),
  data: z.array(
    z.object({
      index: z.number().int().nonnegative().optional(),
      embedding: z.array(z.number().finite()),
    }),
  ),
});

export interface CampusEmbeddingProviderConfig {
  readonly apiKey: string;
  readonly endpoint: string;
  readonly requestedModel: string;
  readonly timeoutMs?: number;
  readonly dimensions?: number;
  readonly maxResponseBytes?: number;
  readonly maxErrorResponseBytes?: number;
  readonly fetchImpl?: typeof fetch;
  /** Set only after the operator opted in to plain http on a private address. */
  readonly allowPrivateHttp?: boolean;
}

export interface CampusEmbeddingResult {
  readonly requestedModel: string;
  readonly responseModel: string | null;
  readonly dimensions: number;
  readonly vector: readonly number[];
}

export interface CampusEmbeddingEnvironmentConfiguration {
  readonly apiKey: string;
  readonly endpoint: string;
  readonly requestedModel: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxErrorResponseBytes: number;
  readonly allowPrivateHttp: boolean;
}

function embeddingBodyLimitFromEnvironment(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  maximum: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error("CAMPUS_EMBEDDING_RESPONSE_LIMIT_INVALID");
  }
  return value;
}

// Private IPv4 ranges (RFC 1918). Plain http is allowed only for these when the
// operator explicitly opts in, for example a local embedding server on a Docker
// bridge gateway address.
function isPrivateIpv4Host(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

function validEndpoint(value: string, allowPrivateHttp = false): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.toString();
    if (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    ) {
      return url.toString();
    }
    if (
      url.protocol === "http:" &&
      allowPrivateHttp &&
      isPrivateIpv4Host(url.hostname)
    ) {
      return url.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function campusEmbeddingTimeoutMsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.PROMPTLAB_CAMPUS_EMBEDDING_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_CAMPUS_EMBEDDING_TIMEOUT_MS;
  const timeoutMs = Number(raw);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1_000 ||
    timeoutMs > MAX_CAMPUS_EMBEDDING_TIMEOUT_MS
  ) {
    throw new Error("CAMPUS_EMBEDDING_TIMEOUT_INVALID");
  }
  return timeoutMs;
}

export function campusEmbeddingConfigurationFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CampusEmbeddingEnvironmentConfiguration | null {
  const apiKey = env.PROMPTLAB_CAMPUS_API_KEY?.trim();
  const endpointValue = env.PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT?.trim();
  const requestedModel = env.PROMPTLAB_CAMPUS_EMBEDDING_MODEL?.trim();
  if (!apiKey || !endpointValue || !requestedModel) return null;
  const allowPrivateHttp =
    env.PROMPTLAB_CAMPUS_EMBEDDING_ALLOW_PRIVATE_HTTP === "1";
  const endpoint = validEndpoint(endpointValue, allowPrivateHttp);
  if (!endpoint) throw new Error("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
  const maxResponseBytes = embeddingBodyLimitFromEnvironment(
    env,
    "PROMPTLAB_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES",
    DEFAULT_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES,
    MAX_CAMPUS_EMBEDDING_RESPONSE_BYTES,
  );
  const maxErrorResponseBytes = embeddingBodyLimitFromEnvironment(
    env,
    "PROMPTLAB_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES",
    Math.min(
      DEFAULT_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES,
      maxResponseBytes,
    ),
    MAX_CAMPUS_EMBEDDING_ERROR_RESPONSE_BYTES,
  );
  if (maxErrorResponseBytes > maxResponseBytes) {
    throw new Error("CAMPUS_EMBEDDING_RESPONSE_LIMIT_INVALID");
  }
  return {
    apiKey,
    endpoint,
    requestedModel,
    timeoutMs: campusEmbeddingTimeoutMsFromEnvironment(env),
    maxResponseBytes,
    maxErrorResponseBytes,
    allowPrivateHttp,
  };
}

/** Calls one explicitly configured embedding endpoint and never retries. */
export class CampusEmbeddingProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly dimensions: number;
  private readonly endpoint: string;
  private readonly maxResponseBytes: number;
  private readonly maxErrorResponseBytes: number;

  constructor(private readonly config: CampusEmbeddingProviderConfig) {
    if (!config.apiKey.trim()) {
      throw new ProviderRequestError(
        "AUTH_REQUIRED",
        "Campus gateway credential is not configured",
      );
    }
    const endpoint = validEndpoint(
      config.endpoint.trim(),
      config.allowPrivateHttp === true,
    );
    if (!endpoint) throw new Error("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
    if (!config.requestedModel.trim()) {
      throw new Error("CAMPUS_EMBEDDING_MODEL_INVALID");
    }
    this.endpoint = endpoint;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_CAMPUS_EMBEDDING_TIMEOUT_MS;
    this.dimensions = config.dimensions ?? CAMPUS_EMBEDDING_DIMENSIONS;
    this.maxResponseBytes =
      config.maxResponseBytes ?? DEFAULT_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES;
    this.maxErrorResponseBytes =
      config.maxErrorResponseBytes ??
      Math.min(
        DEFAULT_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES,
        this.maxResponseBytes,
      );
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > MAX_CAMPUS_EMBEDDING_TIMEOUT_MS
    ) {
      throw new Error("CAMPUS_EMBEDDING_TIMEOUT_INVALID");
    }
    if (!Number.isSafeInteger(this.dimensions) || this.dimensions < 1) {
      throw new Error("CAMPUS_EMBEDDING_DIMENSIONS_INVALID");
    }
    if (
      !Number.isSafeInteger(this.maxResponseBytes) ||
      this.maxResponseBytes < 1 ||
      this.maxResponseBytes > MAX_CAMPUS_EMBEDDING_RESPONSE_BYTES ||
      !Number.isSafeInteger(this.maxErrorResponseBytes) ||
      this.maxErrorResponseBytes < 1 ||
      this.maxErrorResponseBytes > MAX_CAMPUS_EMBEDDING_ERROR_RESPONSE_BYTES ||
      this.maxErrorResponseBytes > this.maxResponseBytes
    ) {
      throw new Error("CAMPUS_EMBEDDING_RESPONSE_LIMIT_INVALID");
    }
  }

  async embed(
    text: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<CampusEmbeddingResult> {
    if (!text.trim()) {
      throw new ProviderRequestError(
        "PROVIDER_RESPONSE_INVALID",
        "Embedding input must not be empty",
      );
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          model: this.config.requestedModel,
          input: text,
        }),
      });
    } catch {
      if (options.signal?.aborted) {
        throw new ProviderRequestError(
          "PROVIDER_ABORTED",
          "Embedding request was canceled",
        );
      }
      if (signal.aborted) {
        throw new ProviderRequestError(
          "PROVIDER_TIMEOUT",
          "Embedding request timed out",
          true,
        );
      }
      throw new ProviderRequestError(
        "PROVIDER_HTTP_ERROR",
        "Campus embedding request failed",
        true,
      );
    }
    if (!response.ok) {
      try {
        await readBoundedResponseBody(
          response,
          this.maxErrorResponseBytes,
          signal,
        );
      } catch (error) {
        throw this.mapBodyReadFailure(
          error,
          options.signal,
          signal,
          this.maxErrorResponseBytes,
        );
      }
      const retryable =
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;
      throw new ProviderRequestError(
        response.status === 401 || response.status === 403
          ? "AUTH_REQUIRED"
          : "PROVIDER_HTTP_ERROR",
        `Campus embedding endpoint returned HTTP ${response.status}`,
        retryable,
      );
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBoundedResponseBody(
        response,
        this.maxResponseBytes,
        signal,
      );
    } catch (error) {
      throw this.mapBodyReadFailure(
        error,
        options.signal,
        signal,
        this.maxResponseBytes,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new ProviderRequestError(
        "PROVIDER_RESPONSE_INVALID",
        "Campus embedding endpoint returned invalid JSON",
      );
    }
    const parsed = EmbeddingResponseSchema.safeParse(json);
    const item = parsed.success ? parsed.data.data[0] : undefined;
    if (
      !parsed.success ||
      parsed.data.data.length !== 1 ||
      !item ||
      (item.index !== undefined && item.index !== 0) ||
      item.embedding.length !== this.dimensions
    ) {
      throw new ProviderRequestError(
        "PROVIDER_RESPONSE_INVALID",
        "Campus embedding response did not match the configured vector profile",
      );
    }
    const norm = Math.hypot(...item.embedding);
    if (!Number.isFinite(norm) || norm === 0) {
      throw new ProviderRequestError(
        "PROVIDER_RESPONSE_INVALID",
        "Campus embedding response contained a zero or invalid vector",
      );
    }
    return {
      requestedModel: this.config.requestedModel,
      responseModel: parsed.data.model ?? null,
      dimensions: this.dimensions,
      vector: item.embedding,
    };
  }

  private mapBodyReadFailure(
    error: unknown,
    callerSignal: AbortSignal | undefined,
    signal: AbortSignal,
    maxBytes: number,
  ): ProviderRequestError {
    if (
      error instanceof BoundedResponseReadError &&
      error.reason === "too_large"
    ) {
      return new ProviderRequestError(
        "PROVIDER_RESPONSE_TOO_LARGE",
        `Campus embedding response exceeded the configured ${maxBytes}-byte safety limit`,
      );
    }
    if (callerSignal?.aborted) {
      return new ProviderRequestError(
        "PROVIDER_ABORTED",
        "Embedding request was canceled",
      );
    }
    if (
      signal.aborted ||
      (error instanceof BoundedResponseReadError && error.reason === "aborted")
    ) {
      return new ProviderRequestError(
        "PROVIDER_TIMEOUT",
        "Embedding request timed out",
        true,
      );
    }
    return new ProviderRequestError(
      "PROVIDER_RESPONSE_INVALID",
      "Campus embedding endpoint returned invalid JSON",
    );
  }
}

export function campusEmbeddingProviderFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): { provider: CampusEmbeddingProvider; requestedModel: string } | null {
  const configuration = campusEmbeddingConfigurationFromEnvironment(env);
  if (!configuration) return null;
  return {
    provider: new CampusEmbeddingProvider(configuration),
    requestedModel: configuration.requestedModel,
  };
}
