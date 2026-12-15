import { describe, expect, it, vi } from "vitest";

import {
  CAMPUS_EMBEDDING_DIMENSIONS,
  DEFAULT_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES,
  DEFAULT_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES,
  CampusEmbeddingProvider,
  campusEmbeddingConfigurationFromEnvironment,
  campusEmbeddingProviderFromEnvironment,
  campusEmbeddingTimeoutMsFromEnvironment,
} from "./campus-embedding.js";

const vector = Array.from(
  { length: CAMPUS_EMBEDDING_DIMENSIONS },
  (_, index) => (index === 0 ? 1 : 0),
);

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Campus embedding provider", () => {
  it("sends one OpenAI-compatible request to the configured endpoint", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({
        model: "embeddinggemma:latest",
        data: [{ index: 0, embedding: vector }],
      }),
    );
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      fetchImpl,
    });

    const result = await provider.embed("2 + 2 = 5");
    const [url, init] = fetchImpl.mock.calls[0]!;

    expect(url).toBe("https://campus.example/v1/embeddings");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer test-only-secret",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "embeddinggemma:latest",
      input: "2 + 2 = 5",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      requestedModel: "embeddinggemma:latest",
      responseModel: "embeddinggemma:latest",
      dimensions: 768,
      vector,
    });
  });

  it("requires an explicit endpoint and model in environment configuration", () => {
    expect(
      campusEmbeddingProviderFromEnvironment({
        PROMPTLAB_CAMPUS_API_KEY: "test-only-secret",
        PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
    expect(
      campusEmbeddingConfigurationFromEnvironment({
        PROMPTLAB_CAMPUS_API_KEY: "test-only-secret",
        PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT:
          "https://campus.example/v1/embeddings",
        PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
    });
  });

  it("rejects non-HTTPS endpoints except loopback test/local endpoints", () => {
    expect(
      () =>
        new CampusEmbeddingProvider({
          apiKey: "test-only-secret",
          endpoint: "http://campus.example/embeddings",
          requestedModel: "embeddinggemma:latest",
        }),
    ).toThrow("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
    expect(
      campusEmbeddingConfigurationFromEnvironment({
        PROMPTLAB_CAMPUS_API_KEY: "test-only-secret",
        PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT: "http://127.0.0.1:11434/api/embed",
        PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
      } as NodeJS.ProcessEnv),
    ).not.toBeNull();
  });

  it.each([
    ["wrong dimensions", { data: [{ embedding: [1, 2, 3] }] }],
    ["zero vector", { data: [{ embedding: Array(768).fill(0) }] }],
    [
      "non-finite vector",
      { data: [{ embedding: [null, ...Array(767).fill(0)] }] },
    ],
    [
      "multiple vectors",
      { data: [{ embedding: vector }, { embedding: vector }] },
    ],
  ])("rejects a malformed response (%s)", async (_label, body) => {
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      fetchImpl: vi.fn<typeof fetch>(async () => response(body)),
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      name: "ProviderRequestError",
      code: "PROVIDER_RESPONSE_INVALID",
    });
  });

  it("marks authentication failures as permanent", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({ error: "private provider detail" }, 401),
    );
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      fetchImpl,
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("bounds a streamed JSON response without Content-Length before parsing", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ data: [{ index: 0, embedding: vector }] }),
          ),
        );
        controller.close();
      },
    });
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      maxResponseBytes: 64,
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(body)),
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });
  });

  it("checks declared error body lengths before consuming the body", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(128));
      },
      cancel() {
        canceled = true;
      },
    });
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      maxResponseBytes: 128,
      maxErrorResponseBytes: 32,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(body, {
            status: 401,
            headers: { "content-length": "128" },
          }),
      ),
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });
    expect(canceled).toBe(true);
  });

  it("caps streamed HTTP error bodies when Content-Length is missing", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(24));
        controller.enqueue(new Uint8Array(24));
        controller.close();
      },
    });
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      maxResponseBytes: 128,
      maxErrorResponseBytes: 32,
      fetchImpl: vi.fn<typeof fetch>(
        async () => new Response(body, { status: 503 }),
      ),
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });
  });

  it("bounds cleanup after a body read is aborted even when cancel never settles", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      timeoutMs: 10,
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(body)),
    });
    const startedAt = performance.now();

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_TIMEOUT",
      retryable: true,
    });

    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it.each([
    [400, false],
    [429, true],
    [503, true],
  ])("classifies HTTP %i as retryable=%s", async (status, retryable) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({ error: "redacted provider error" }, status),
    );
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      fetchImpl,
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_HTTP_ERROR",
      retryable,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses the bounded embedding timeout setting", () => {
    expect(
      campusEmbeddingTimeoutMsFromEnvironment({} as NodeJS.ProcessEnv),
    ).toBe(60_000);
    expect(
      campusEmbeddingTimeoutMsFromEnvironment({
        PROMPTLAB_CAMPUS_EMBEDDING_TIMEOUT_MS: "120000",
      } as NodeJS.ProcessEnv),
    ).toBe(120_000);
    expect(() =>
      campusEmbeddingTimeoutMsFromEnvironment({
        PROMPTLAB_CAMPUS_EMBEDDING_TIMEOUT_MS: "150001",
      } as NodeJS.ProcessEnv),
    ).toThrow("CAMPUS_EMBEDDING_TIMEOUT_INVALID");
  });

  it("publishes bounded embedding response defaults and accepts safe overrides", () => {
    expect(DEFAULT_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES).toBe(256 * 1024);
    expect(DEFAULT_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES).toBe(64 * 1024);
    expect(
      campusEmbeddingConfigurationFromEnvironment({
        PROMPTLAB_CAMPUS_API_KEY: "test-only-secret",
        PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT:
          "https://campus.example/v1/embeddings",
        PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
        PROMPTLAB_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES: "128000",
        PROMPTLAB_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES: "16000",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      maxResponseBytes: 128_000,
      maxErrorResponseBytes: 16_000,
    });
  });

  it("marks timeouts as retryable without retrying inside the provider", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!(signal instanceof AbortSignal)) {
            reject(new Error("Expected request signal"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    const provider = new CampusEmbeddingProvider({
      apiKey: "test-only-secret",
      endpoint: "https://campus.example/v1/embeddings",
      requestedModel: "embeddinggemma:latest",
      timeoutMs: 10,
      fetchImpl,
    });

    await expect(provider.embed("input")).rejects.toMatchObject({
      code: "PROVIDER_TIMEOUT",
      retryable: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("Campus embedding private HTTP opt-in", () => {
  const base = {
    PROMPTLAB_CAMPUS_API_KEY: "key",
    PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
  };

  it("refuses plain http to a private address by default", () => {
    expect(() =>
      campusEmbeddingConfigurationFromEnvironment({
        ...base,
        PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT:
          "http://172.18.0.1:11434/v1/embeddings",
      }),
    ).toThrow("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
  });

  it("accepts plain http to a private address when explicitly enabled", () => {
    const configuration = campusEmbeddingConfigurationFromEnvironment({
      ...base,
      PROMPTLAB_CAMPUS_EMBEDDING_ALLOW_PRIVATE_HTTP: "1",
      PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT:
        "http://172.18.0.1:11434/v1/embeddings",
    });
    expect(configuration?.endpoint).toContain("172.18.0.1");
  });

  it("still refuses plain http to a public address even when enabled", () => {
    expect(() =>
      campusEmbeddingConfigurationFromEnvironment({
        ...base,
        PROMPTLAB_CAMPUS_EMBEDDING_ALLOW_PRIVATE_HTTP: "1",
        PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT: "http://8.8.8.8/v1/embeddings",
      }),
    ).toThrow("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
  });
});

describe("Campus embedding provider private HTTP", () => {
  it("accepts a private http endpoint when the configuration opted in", () => {
    const configuration = campusEmbeddingConfigurationFromEnvironment({
      PROMPTLAB_CAMPUS_API_KEY: "key",
      PROMPTLAB_CAMPUS_EMBEDDING_MODEL: "embeddinggemma:latest",
      PROMPTLAB_CAMPUS_EMBEDDING_ALLOW_PRIVATE_HTTP: "1",
      PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT:
        "http://172.18.0.1:11434/v1/embeddings",
    });
    expect(configuration).not.toBeNull();
    expect(
      () =>
        new CampusEmbeddingProvider({ ...configuration!, fetchImpl: fetch }),
    ).not.toThrow();
  });

  it("still refuses a private http endpoint in the provider without opt-in", () => {
    expect(
      () =>
        new CampusEmbeddingProvider({
          apiKey: "key",
          endpoint: "http://172.18.0.1:11434/v1/embeddings",
          requestedModel: "embeddinggemma:latest",
        }),
    ).toThrow("CAMPUS_EMBEDDING_ENDPOINT_INVALID");
  });
});
