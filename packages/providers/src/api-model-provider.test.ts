import { describe, expect, it, vi } from "vitest";

import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  ApiModelProvider,
  ApiModelProviderError,
  DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT,
  GEMINI_MODELS_ENDPOINT,
  OPENAI_RESPONSES_ENDPOINT,
  apiModelProviderFromEnvironment,
  apiModelProviderStatusFromEnvironment,
  type ApiModelProviderId,
} from "./api-model-provider.js";

const API_KEY = "fixture-api-key-do-not-leak";
const PROMPT = "private fixture prompt";
const request = (model: string, content = PROMPT) => ({
  model,
  purpose: "optimizer" as const,
  maxOutputTokens: 128,
  messages: [
    { role: "system" as const, content: "system instruction" },
    { role: "user" as const, content },
  ],
});

const cases: Array<{
  provider: ApiModelProviderId;
  model: string;
  url: string;
  response: unknown;
  expectedResponseModel: string;
  expectedId: string;
  expectedOutputTokens: number;
}> = [
  {
    provider: "openai_api",
    model: "gpt-4.1-mini",
    url: OPENAI_RESPONSES_ENDPOINT,
    response: {
      id: "resp_openai_1",
      model: "gpt-4.1-mini-2025-04-14",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: "hello from fixture" }],
        },
      ],
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        input_tokens_details: { cached_tokens: 3 },
      },
    },
    expectedResponseModel: "gpt-4.1-mini-2025-04-14",
    expectedId: "resp_openai_1",
    expectedOutputTokens: 7,
  },
  {
    provider: "anthropic_api",
    model: "claude-3-5-haiku-latest",
    url: ANTHROPIC_MESSAGES_ENDPOINT,
    response: {
      id: "msg_anthropic_1",
      model: "claude-3-5-haiku-latest",
      content: [{ type: "text", text: "hello from fixture" }],
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
      },
    },
    expectedResponseModel: "claude-3-5-haiku-latest",
    expectedId: "msg_anthropic_1",
    expectedOutputTokens: 7,
  },
  {
    provider: "gemini_api",
    model: "gemini-2.0-flash",
    url: `${GEMINI_MODELS_ENDPOINT}/gemini-2.0-flash:generateContent`,
    response: {
      responseId: "gemini_response_1",
      modelVersion: "gemini-2.0-flash-001",
      candidates: [{ content: { parts: [{ text: "hello from fixture" }] } }],
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 2,
        totalTokenCount: 20,
        cachedContentTokenCount: 3,
      },
    },
    expectedResponseModel: "gemini-2.0-flash-001",
    expectedId: "gemini_response_1",
    expectedOutputTokens: 9,
  },
  {
    provider: "deepseek_api",
    model: "deepseek-chat",
    url: DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT,
    response: {
      id: "chatcmpl_deepseek_1",
      model: "deepseek-chat",
      choices: [
        { message: { role: "assistant", content: "hello from fixture" } },
      ],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        prompt_cache_hit_tokens: 3,
      },
    },
    expectedResponseModel: "deepseek-chat",
    expectedId: "chatcmpl_deepseek_1",
    expectedOutputTokens: 7,
  },
];

function providerWithFixture(
  provider: ApiModelProviderId,
  model: string,
  response: Response,
  options: ConstructorParameters<typeof ApiModelProvider>[2] = {},
) {
  const fetchImpl = vi.fn<typeof fetch>(async () => response);
  const adapter = new ApiModelProvider(provider, API_KEY, {
    ...options,
    fetchImpl,
    allowedModels: [model],
  });
  return { adapter, fetchImpl };
}

function sseResponse(events: string[]): Response {
  return new Response(`${events.join("\n\n")}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("API model provider environment configuration", () => {
  it("reports safe model metadata without returning configured credentials", () => {
    const status = apiModelProviderStatusFromEnvironment("openai_api", {
      PROMPTLAB_OPENAI_API_KEY: API_KEY,
      PROMPTLAB_OPENAI_MODEL: "gpt-4.1-mini",
      PROMPTLAB_OPENAI_MODELS: "gpt-4.1-mini, gpt-4o-mini",
    });

    expect(status).toEqual({
      provider: "openai_api",
      keyConfigured: true,
      defaultModel: "gpt-4.1-mini",
      allowedModels: ["gpt-4.1-mini", "gpt-4o-mini"],
      modelIds: ["gpt-4.1-mini", "gpt-4o-mini"],
      apiKeyEnvName: "PROMPTLAB_OPENAI_API_KEY",
      modelEnvName: "PROMPTLAB_OPENAI_MODEL",
      modelsEnvName: "PROMPTLAB_OPENAI_MODELS",
      configurationError: null,
    });
    expect(JSON.stringify(status)).not.toContain(API_KEY);
  });

  it("keeps invalid model values out of status and factory errors", () => {
    const env = {
      PROMPTLAB_GEMINI_API_KEY: API_KEY,
      PROMPTLAB_GEMINI_MODEL: "../../leak-this-value",
      PROMPTLAB_GEMINI_MODELS: "gemini-2.0-flash,not a model",
    };

    const status = apiModelProviderStatusFromEnvironment("gemini_api", env);
    expect(status.defaultModel).toBeNull();
    expect(status.modelIds).toEqual(["gemini-2.0-flash"]);
    expect(status.configurationError).toBe("INVALID_DEFAULT_MODEL");
    expect(JSON.stringify(status)).not.toContain("leak-this-value");
    expect(JSON.stringify(status)).not.toContain(API_KEY);

    try {
      apiModelProviderFromEnvironment("gemini_api", env);
      throw new Error("expected factory to reject invalid model configuration");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiModelProviderError);
      expect((error as Error).message).not.toContain(API_KEY);
      expect((error as Error).message).not.toContain("leak-this-value");
    }
  });

  it("fails closed when an optional model allow-list contains an invalid ID", () => {
    const env = {
      PROMPTLAB_GEMINI_API_KEY: API_KEY,
      PROMPTLAB_GEMINI_MODEL: "gemini-2.0-flash",
      PROMPTLAB_GEMINI_MODELS: "gemini-2.0-flash,not a model",
    };
    const status = apiModelProviderStatusFromEnvironment("gemini_api", env);

    expect(status.configurationError).toBe("INVALID_MODEL_ALLOW_LIST");
    expect(status.defaultModel).toBe("gemini-2.0-flash");
    expect(status.modelIds).toEqual(["gemini-2.0-flash"]);
    expect(JSON.stringify(status)).not.toContain(API_KEY);
    expect(JSON.stringify(status)).not.toContain("not a model");
    expect(() => apiModelProviderFromEnvironment("gemini_api", env)).toThrow(
      "API model provider configuration is invalid",
    );
  });

  it("returns no adapter when the provider key is not configured", () => {
    expect(apiModelProviderFromEnvironment("deepseek_api", {})).toBeNull();
  });

  it("keeps the configured key out of returned adapter serialization", () => {
    const adapter = apiModelProviderFromEnvironment("openai_api", {
      PROMPTLAB_OPENAI_API_KEY: API_KEY,
      PROMPTLAB_OPENAI_MODEL: "gpt-4.1-mini",
    });

    expect(adapter).toBeInstanceOf(ApiModelProvider);
    expect(JSON.stringify(adapter)).not.toContain(API_KEY);
  });
});

describe("API model provider JSON adapters", () => {
  it("sends Qwen vLLM requests with thinking disabled", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/tokenize")) {
        return new Response(JSON.stringify({ count: 10 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-vllm-1",
          model: "Qwen/Qwen3.5-9B",
          choices: [
            {
              message: { role: "assistant", content: "OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }),
        { status: 200 },
      );
    });
    const adapter = new ApiModelProvider("vllm_local", "", {
      fetchImpl,
      baseUrl: "http://127.0.0.1:8000/v1",
      allowedModels: ["Qwen/Qwen3.5-9B"],
    });

    const result = await adapter.complete(request("Qwen/Qwen3.5-9B"));
    const tokenizeCall = fetchImpl.mock.calls[0]!;
    expect(String(tokenizeCall[0])).toBe("http://127.0.0.1:8000/tokenize");
    const [url, init] = fetchImpl.mock.calls[1]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(url).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(result).toMatchObject({
      provider: "vllm_local",
      responseModel: "Qwen/Qwen3.5-9B",
      text: "OK",
    });
  });

  it("sends temperature and a strict JSON schema to vLLM only when given", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/tokenize")) {
        return new Response(JSON.stringify({ count: 10 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-vllm-2",
          model: "Qwen/Qwen3.5-9B",
          choices: [
            {
              message: { role: "assistant", content: "{}" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }),
        { status: 200 },
      );
    });
    const adapter = new ApiModelProvider("vllm_local", "", {
      fetchImpl,
      baseUrl: "http://127.0.0.1:8000/v1",
      allowedModels: ["Qwen/Qwen3.5-9B"],
    });
    const schema = {
      type: "object",
      properties: {},
      additionalProperties: false,
    };

    await adapter.complete({
      ...request("Qwen/Qwen3.5-9B"),
      temperature: 0,
      jsonSchema: schema,
    });
    const [, init] = fetchImpl.mock.calls[1]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.temperature).toBe(0);
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "workspace_planner_action", schema, strict: true },
    });
  });

  it("sends model card sampling controls and a named schema to vLLM", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/tokenize")) {
        return new Response(JSON.stringify({ count: 10 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-vllm-3",
          model: "Qwen/Qwen3.5-9B",
          choices: [
            {
              message: { role: "assistant", content: "{}" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }),
        { status: 200 },
      );
    });
    const adapter = new ApiModelProvider("vllm_local", "", {
      fetchImpl,
      baseUrl: "http://127.0.0.1:8000/v1",
      allowedModels: ["Qwen/Qwen3.5-9B"],
    });
    const schema = {
      type: "object",
      properties: {},
      additionalProperties: false,
    };

    await adapter.complete({
      ...request("Qwen/Qwen3.5-9B"),
      temperature: 0.2,
      topP: 0.8,
      topK: 20,
      presencePenalty: 0,
      seed: 7,
      jsonSchema: schema,
      jsonSchemaName: "pahami_task_spec",
    });
    const [, init] = fetchImpl.mock.calls[1]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      temperature: 0.2,
      top_p: 0.8,
      top_k: 20,
      presence_penalty: 0,
      seed: 7,
    });
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "pahami_task_spec", schema, strict: true },
    });
  });

  it.each(cases)(
    "uses the native $provider request and maps its response",
    async (entry) => {
      const { adapter, fetchImpl } = providerWithFixture(
        entry.provider,
        entry.model,
        new Response(JSON.stringify(entry.response), { status: 200 }),
      );

      const completion = await adapter.complete(request(entry.model));
      const [url, init] = fetchImpl.mock.calls[0]!;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

      expect(url).toBe(entry.url);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(completion).toMatchObject({
        provider: entry.provider,
        requestedModel: entry.model,
        responseModel: entry.expectedResponseModel,
        responseId: entry.expectedId,
        text: "hello from fixture",
        usage: {
          inputTokens: { status: "reported", value: 11 },
          outputTokens: {
            status: "reported",
            value: entry.expectedOutputTokens,
          },
          cacheReadTokens: { status: "reported", value: 3 },
          completeness: "complete",
          responseId: entry.expectedId,
        },
      });
      expect(headers.get("content-type")).toBe("application/json");
      if (
        entry.provider === "openai_api" ||
        entry.provider === "deepseek_api"
      ) {
        expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
      } else {
        expect(headers.get("x-api-key") ?? headers.get("x-goog-api-key")).toBe(
          API_KEY,
        );
      }
      expect(String(url)).not.toContain(API_KEY);
      expect(String(init?.body)).not.toContain(API_KEY);
      expect(body).not.toHaveProperty("purpose");
      expect(body).not.toHaveProperty("think");
      expect(body).not.toHaveProperty("reasoning_effort");

      if (entry.provider === "openai_api") {
        expect(body).toMatchObject({ store: false, max_output_tokens: 128 });
        expect(body).toHaveProperty("input");
      } else if (entry.provider === "anthropic_api") {
        expect(headers.get("anthropic-version")).toBe("2023-06-01");
        expect(body).toMatchObject({
          max_tokens: 128,
          system: "system instruction",
        });
        expect(body).not.toHaveProperty("messages.0.role", "system");
      } else if (entry.provider === "gemini_api") {
        expect(headers.get("x-goog-api-key")).toBe(API_KEY);
        expect(body).toMatchObject({
          systemInstruction: { parts: [{ text: "system instruction" }] },
          generationConfig: { maxOutputTokens: 128 },
        });
      } else {
        expect(body).toMatchObject({ max_tokens: 128, stream: false });
      }
    },
  );

  it("rejects invalid and disallowed model IDs before network access", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new ApiModelProvider("openai_api", API_KEY, {
      fetchImpl,
      allowedModels: ["gpt-4.1-mini"],
    });

    await expect(
      adapter.complete(request("gpt-4.1-mini/../../bad")),
    ).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(
      adapter.complete(request("gpt-4o-mini")),
    ).rejects.toMatchObject({
      code: "MODEL_NOT_ALLOWED",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(Array.from({ length: 15 }, (_unused, index) => index + 1))(
    "rejects OpenAI output budgets below 16 before fetch (%i)",
    async (maxOutputTokens) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const adapter = new ApiModelProvider("openai_api", API_KEY, {
        fetchImpl,
      });

      await expect(
        adapter.complete({
          ...request("gpt-4.1-mini"),
          maxOutputTokens,
        }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("rejects conservative UTF-8 input overflow before fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new ApiModelProvider("gemini_api", API_KEY, {
      fetchImpl,
      limits: { maxInputTokens: 400 },
    });

    await expect(
      adapter.complete(request("gemini-2.0-flash", "猫".repeat(120))),
    ).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("enforces configured output and combined context budgets", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const outputLimited = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl,
      limits: { maxOutputTokens: 100 },
    });
    await expect(
      outputLimited.complete(request("deepseek-chat")),
    ).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
    expect(fetchImpl).not.toHaveBeenCalled();

    const contextLimited = new ApiModelProvider("openai_api", API_KEY, {
      fetchImpl,
      limits: {
        maxInputTokens: 350,
        maxOutputTokens: 200,
        contextWindowTokens: 400,
        reserveTokens: 64,
      },
    });
    await expect(
      contextLimited.complete(request("gpt-4.1-mini")),
    ).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "keeps output unknown when thinking usage is absent",
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
      output: {
        status: "unknown",
        value: null,
        reason: "Provider did not report thinking token usage",
      },
      completeness: "partial",
    },
    {
      name: "accepts an explicitly reported zero thinking count",
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 0,
      },
      output: { status: "reported", value: 7 },
      completeness: "complete",
    },
    {
      name: "marks malformed thinking usage unknown instead of undercounting",
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: 7,
        thoughtsTokenCount: "invalid",
        totalTokenCount: 18,
      },
      output: {
        status: "unknown",
        value: null,
        reason: "Provider reported invalid thinking token usage",
      },
      completeness: "partial",
    },
    {
      name: "does not infer missing candidate usage from totalTokenCount",
      usageMetadata: {
        promptTokenCount: 11,
        thoughtsTokenCount: 3,
        totalTokenCount: 14,
      },
      output: {
        status: "unknown",
        value: null,
        reason: "Provider did not report candidate token usage",
      },
      completeness: "partial",
    },
    {
      name: "marks malformed candidate usage unknown",
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: "7",
        thoughtsTokenCount: 3,
      },
      output: {
        status: "unknown",
        value: null,
        reason: "Provider reported invalid candidate token usage",
      },
      completeness: "partial",
    },
    {
      name: "keeps usage unknown when the provider omits all token counts",
      usageMetadata: {},
      output: {
        status: "unknown",
        value: null,
        reason: "Provider did not report candidate token usage",
      },
      completeness: "unknown",
    },
  ])("maps Gemini usage safely: $name", async (entry) => {
    const response = {
      responseId: "gemini_usage_fixture",
      candidates: [{ content: { parts: [{ text: "hello" }] } }],
      usageMetadata: entry.usageMetadata,
    };
    const { adapter } = providerWithFixture(
      "gemini_api",
      "gemini-2.0-flash",
      new Response(JSON.stringify(response), { status: 200 }),
    );

    const completion = await adapter.complete(request("gemini-2.0-flash"));
    expect(completion.usage.outputTokens).toMatchObject(entry.output);
    expect(completion.usage.completeness).toBe(entry.completeness);
  });

  it("rejects a request that exceeds the byte limit before fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl,
      limits: { maxRequestBytes: 80 },
    });

    await expect(
      adapter.complete(request("deepseek-chat", "x".repeat(500))),
    ).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("API model provider native stream adapters", () => {
  const streamCases: Array<{
    provider: ApiModelProviderId;
    model: string;
    url: string;
    events: string[];
    expectedOutputTokens?: number;
  }> = [
    {
      provider: "openai_api",
      model: "gpt-4.1-mini",
      url: OPENAI_RESPONSES_ENDPOINT,
      events: [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_stream", model: "gpt-4.1-mini" } })}`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_stream", model: "gpt-4.1-mini", usage: { input_tokens: 4, output_tokens: 2 }, output: [] } })}`,
      ],
    },
    {
      provider: "anthropic_api",
      model: "claude-3-5-haiku-latest",
      url: ANTHROPIC_MESSAGES_ENDPOINT,
      events: [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_stream", model: "claude-3-5-haiku-latest", usage: { input_tokens: 4 } } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hello" } })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 2 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
      ],
    },
    {
      provider: "gemini_api",
      model: "gemini-2.0-flash",
      url: `${GEMINI_MODELS_ENDPOINT}/gemini-2.0-flash:streamGenerateContent?alt=sse`,
      events: [
        `data: ${JSON.stringify({ responseId: "gemini_stream", modelVersion: "gemini-2.0-flash", candidates: [{ content: { parts: [{ text: "hello" }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } })}`,
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }], usageMetadata: { thoughtsTokenCount: 3, totalTokenCount: 9 } })}`,
      ],
      expectedOutputTokens: 5,
    },
    {
      provider: "deepseek_api",
      model: "deepseek-chat",
      url: DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT,
      events: [
        `data: ${JSON.stringify({ id: "deepseek_stream", model: "deepseek-chat", choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] })}`,
        `data: ${JSON.stringify({ id: "deepseek_stream", model: "deepseek-chat", choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } })}`,
        "data: [DONE]",
      ],
    },
  ];

  it.each(streamCases)("parses the native $provider stream", async (entry) => {
    const { adapter, fetchImpl } = providerWithFixture(
      entry.provider,
      entry.model,
      sseResponse(entry.events),
    );

    const completion = await adapter.completeStreaming(request(entry.model));
    const [url, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(url).toBe(entry.url);
    expect(completion.text).toBe("hello");
    expect(completion.usage.inputTokens).toMatchObject({
      status: "reported",
      value: 4,
    });
    expect(completion.usage.outputTokens).toMatchObject({
      status: "reported",
      value: entry.expectedOutputTokens ?? 2,
    });
    if (entry.provider === "gemini_api") {
      expect(String(url)).toContain(":streamGenerateContent?alt=sse");
    } else {
      expect(body).toHaveProperty("stream", true);
    }
    expect(String(init?.body)).not.toContain(API_KEY);
    if (entry.provider === "openai_api") expect(body.store).toBe(false);
    if (entry.provider === "deepseek_api") {
      expect(body).toHaveProperty("stream_options.include_usage", true);
    }
  });
});

describe("API model provider failures", () => {
  it("sanitizes provider HTTP bodies and transport errors", async () => {
    const httpError = providerWithFixture(
      "deepseek_api",
      "deepseek-chat",
      new Response(
        JSON.stringify({ error: `key=${API_KEY} prompt=${PROMPT}` }),
        { status: 500 },
      ),
    );
    const httpFailure = await httpError.adapter
      .complete(request("deepseek-chat"))
      .then(
        () => null,
        (failure: unknown) => failure,
      );
    expect(httpFailure).toMatchObject({ code: "HTTP_ERROR" });
    expect(String(httpFailure)).not.toContain(API_KEY);
    expect(String(httpFailure)).not.toContain(PROMPT);

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error(`transport leaked ${API_KEY} ${PROMPT}`);
    });
    const adapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl,
    });
    await expect(
      adapter.complete(request("deepseek-chat")),
    ).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: expect.not.stringContaining(API_KEY),
    });
    await expect(
      adapter.complete(request("deepseek-chat")),
    ).rejects.not.toThrow(PROMPT);
  });

  it("rejects malformed JSON and empty visible completions", async () => {
    const malformed = providerWithFixture(
      "openai_api",
      "gpt-4.1-mini",
      new Response("not json", { status: 200 }),
    );
    await expect(
      malformed.adapter.complete(request("gpt-4.1-mini")),
    ).rejects.toMatchObject({
      code: "RESPONSE_INVALID",
    });

    const empty = providerWithFixture(
      "openai_api",
      "gpt-4.1-mini",
      new Response(JSON.stringify({ id: "resp_empty", output: [] }), {
        status: 200,
      }),
    );
    await expect(
      empty.adapter.complete(request("gpt-4.1-mini")),
    ).rejects.toMatchObject({
      code: "RESPONSE_INVALID",
    });
  });

  it("rejects oversized response bodies without exposing their contents", async () => {
    const largeResponse = providerWithFixture(
      "openai_api",
      "gpt-4.1-mini",
      new Response("x".repeat(500), { status: 200 }),
      { limits: { maxResponseBytes: 100, maxErrorResponseBytes: 50 } },
    );

    const error = await largeResponse.adapter
      .complete(request("gpt-4.1-mini"))
      .then(
        () => null,
        (failure: unknown) => failure,
      );
    expect(error).toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    expect(String(error)).not.toContain("x".repeat(80));
  });

  it("propagates caller cancellation and enforces its finite timeout", async () => {
    const waitingFetch: typeof fetch = async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
      });
    const adapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl: waitingFetch,
      timeoutMs: 1_000,
    });
    const controller = new AbortController();
    const canceled = adapter.complete(request("deepseek-chat"), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: "REQUEST_ABORTED" });

    const timeoutAdapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl: waitingFetch,
      timeoutMs: 5,
    });
    await expect(
      timeoutAdapter.complete(request("deepseek-chat")),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
    });
  });

  it("times out stalled streamed reads and sanitizes request hook errors", async () => {
    const stalledFetch: typeof fetch = async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
      });
    const timeoutAdapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl: stalledFetch,
      timeoutMs: 5,
    });
    await expect(
      timeoutAdapter.completeStreaming(request("deepseek-chat")),
    ).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });

    const fetchImpl = vi.fn<typeof fetch>();
    const hookAdapter = new ApiModelProvider("deepseek_api", API_KEY, {
      fetchImpl,
    });
    const hookError = await hookAdapter
      .complete(request("deepseek-chat"), {
        beforeRequest: () => {
          throw new Error(`hook error includes ${API_KEY}`);
        },
      })
      .then(
        () => null,
        (failure: unknown) => failure,
      );

    expect(hookError).toMatchObject({ code: "NETWORK_ERROR" });
    expect(String(hookError)).not.toContain(API_KEY);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
