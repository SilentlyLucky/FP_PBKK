import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CampusChatProvider, ProviderRequestError } from "./campus.js";
import {
  CAMPUS_TOKENIZER_CACHE_MAX_ENTRIES,
  CAMPUS_TOKENIZER_CACHE_TTL_MS,
  CAMPUS_TOKENIZER_WORKER_TIMEOUT_MS,
  campusTokenAccountingConfigurationFromEnvironment,
  clearCampusTokenAccountingCache,
  measureCampusRequestTokenAccounting,
  runCampusTokenizerWorker,
} from "./campus-token-accounting.js";

const directories: string[] = [];
const qwenRequest = {
  model: "qwen3:14b",
  purpose: "optimizer" as const,
  messages: [{ role: "user" as const, content: "pertanyaan sintetis" }],
};

async function makeLocalTokenizer(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "promptlab-tokenizer-test-"));
  directories.push(directory);
  await writeFile(join(directory, "tokenizer.json"), '{"version":"test"}');
  await writeFile(
    join(directory, "tokenizer_config.json"),
    JSON.stringify({
      name_or_path: "Qwen/Qwen3-14B",
      _commit_hash: "a".repeat(40),
      chat_template:
        "{% for message in messages %}{{ message.content }}{% endfor %}",
    }),
  );
  return directory;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(async () => {
  clearCampusTokenAccountingCache();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Campus token accounting", () => {
  it("defaults off and validates explicit local tokenizer configuration", () => {
    expect(
      campusTokenAccountingConfigurationFromEnvironment(
        {} as NodeJS.ProcessEnv,
      ),
    ).toEqual({
      mode: "off",
    });
    expect(
      campusTokenAccountingConfigurationFromEnvironment({
        PROMPTLAB_CAMPUS_TOKENIZER_PATH: "/local/qwen-tokenizer",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      mode: "reference",
      tokenizerPath: "/local/qwen-tokenizer",
    });
    expect(() =>
      campusTokenAccountingConfigurationFromEnvironment({
        PROMPTLAB_CAMPUS_TOKENIZER_MODE: "exact-ish",
      } as NodeJS.ProcessEnv),
    ).toThrow("CAMPUS_TOKENIZER_MODE_INVALID");
  });

  it("passes complete Unicode messages to the local tokenizer and caches only metadata", async () => {
    const tokenizerPath = await makeLocalTokenizer();
    const requestBody = JSON.stringify({
      model: "qwen3:14b",
      messages: [
        { role: "system", content: "Jawab dalam Bahasa Indonesia." },
        { role: "user", content: "Berapa ２ + ３? 🧮 東京" },
      ],
      max_tokens: 128,
      stream: false,
      response_format: { type: "json_schema", json_schema: { name: "answer" } },
    });
    const runWorker = vi.fn(async (request) => ({
      status: "counted" as const,
      renderedPromptTokens: 26,
      requestSchemaTokens: 9,
      tokenizerId: "Qwen/Qwen3-14B",
      revision: "a".repeat(40),
      tokenizerSha256: "b".repeat(64),
      templateSha256: "c".repeat(64),
      backendVersion: "transformers/test;tokenizers/test",
    }));

    const measurement = await measureCampusRequestTokenAccounting(
      {
        body: requestBody,
        requestedModel: "qwen3:14b",
        config: { mode: "reference", tokenizerPath },
      },
      runWorker,
    );
    const repeated = await measureCampusRequestTokenAccounting(
      {
        body: requestBody,
        requestedModel: "qwen3:14b",
        config: { mode: "reference", tokenizerPath },
      },
      runWorker,
    );

    expect(runWorker).toHaveBeenCalledOnce();
    expect(runWorker.mock.calls[0]?.[0].messages[1]).toMatchObject({
      content: "Berapa ２ + ３? 🧮 東京",
    });
    expect(runWorker.mock.calls[0]?.[0].response_format).toBeTruthy();
    expect(measurement).toMatchObject({
      status: "reference",
      renderedPromptTokens: 26,
      requestSchemaTokens: 9,
      tokenizer: {
        id: "Qwen/Qwen3-14B",
        revision: "a".repeat(40),
      },
    });
    expect(repeated).toEqual(measurement);
    expect(CAMPUS_TOKENIZER_CACHE_MAX_ENTRIES).toBe(128);
    expect(CAMPUS_TOKENIZER_CACHE_TTL_MS).toBe(300_000);
  });

  it("does not attest a tokenizer with a mismatched model or an unpinned template", async () => {
    const tokenizerPath = await makeLocalTokenizer();
    const tokenizerSha256 = sha256('{"version":"test"}');
    const templateSha256 = sha256(
      "{% for message in messages %}{{ message.content }}{% endfor %}",
    );
    const runWorker = vi.fn(async () => ({
      status: "counted" as const,
      renderedPromptTokens: 26,
      requestSchemaTokens: null,
      tokenizerId: "Qwen/Qwen2.5-VL-3B-Instruct",
      revision: "a".repeat(40),
      tokenizerSha256,
      templateSha256,
      backendVersion: "transformers/test;tokenizers/test",
    }));
    const result = await measureCampusRequestTokenAccounting(
      {
        body: JSON.stringify({
          model: "qwen3:14b",
          messages: qwenRequest.messages,
        }),
        requestedModel: "qwen3:14b",
        config: {
          mode: "required",
          tokenizerPath,
          tokenizerId: "Qwen/Qwen3-14B",
          tokenizerRevision: "a".repeat(40),
          tokenizerBackendVersion: "transformers/test;tokenizers/test",
          tokenizerSha256,
          gatewayModel: "qwen3:14b",
          gatewayTemplateSha256: templateSha256,
        },
      },
      runWorker,
    );

    expect(result).toMatchObject({
      status: "unavailable",
      reasonCode: "TOKENIZER_ATTESTATION_MISMATCH",
      renderedPromptTokens: null,
      tokenizer: { id: "Qwen/Qwen2.5-VL-3B-Instruct" },
    });
  });

  it("fails required mode closed when local tokenizer capability is missing", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const onTelemetry = vi.fn();
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      tokenAccounting: { mode: "required" },
    });

    await expect(
      provider.complete(qwenRequest, { onTelemetry }),
    ).rejects.toMatchObject({
      code: "PROVIDER_REQUEST_LIMIT",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        failureCode: "PROVIDER_REQUEST_LIMIT",
        input: expect.objectContaining({ tokenCountStatus: "unavailable" }),
      }),
    );
  });

  it("retains the conservative UTF-8 admission gate even when exact counting is disabled", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      tokenAccounting: { mode: "off" },
      limits: { qwenInputTokenBudget: 512 },
    });

    await expect(
      provider.complete({
        ...qwenRequest,
        messages: [{ role: "user", content: "A".repeat(900) }],
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_REQUEST_LIMIT",
      message: expect.stringContaining("UTF-8 upper-bound"),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("emits bounded telemetry without prompt, response, or credential text", async () => {
    const promptSecret = "private prompt 東京";
    const responseSecret = "private completion text";
    const keySecret = "test-only-secret";
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            model: "qwen3:14b",
            choices: [{ message: { content: responseSecret } }],
            usage: { prompt_tokens: 21, completion_tokens: 4 },
          }),
          { status: 200 },
        ),
    );
    const onTelemetry = vi.fn();
    const provider = new CampusChatProvider({
      apiKey: keySecret,
      fetchImpl,
      tokenAccounting: { mode: "off" },
    });

    await provider.complete(
      {
        ...qwenRequest,
        messages: [{ role: "user", content: promptSecret }],
      },
      { onTelemetry },
    );

    const serializedEvent = JSON.stringify(onTelemetry.mock.calls[0]?.[0]);
    expect(serializedEvent).not.toContain(promptSecret);
    expect(serializedEvent).not.toContain(responseSecret);
    expect(serializedEvent).not.toContain(keySecret);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaVersion: "campus-request-telemetry-v1",
        input: expect.objectContaining({
          serializedUtf8Bytes: expect.any(Number),
          conservativeUpperBoundTokens: expect.any(Number),
          tokenCountStatus: "disabled",
        }),
        usage: {
          inputTokens: 21,
          inputStatus: "reported",
          outputTokens: 4,
          outputStatus: "reported",
          promptTokenDifference: null,
        },
        latencyMs: expect.any(Number),
      }),
    );
  });

  it("preserves gateway usage in failure telemetry after a truncated stream", async () => {
    const promptSecret = "private streamed prompt 東京";
    const completionSecret = "private streamed completion";
    const events = [
      {
        model: "qwen3:14b",
        choices: [
          {
            delta: { content: `{"answer":"${completionSecret}` },
            finish_reason: "length",
          },
        ],
      },
      {
        model: "qwen3:14b",
        choices: [],
        usage: { prompt_tokens: 333, completion_tokens: 128 },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("");
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(`${events}data: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const onTelemetry = vi.fn();
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      tokenAccounting: { mode: "off" },
    });

    await expect(
      provider.completeStreaming(
        { ...qwenRequest, messages: [{ role: "user", content: promptSecret }] },
        { onTelemetry },
      ),
    ).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_INVALID",
      diagnostics: { outputTruncated: true },
    });

    const serializedEvent = JSON.stringify(onTelemetry.mock.calls[0]?.[0]);
    expect(serializedEvent).not.toContain(promptSecret);
    expect(serializedEvent).not.toContain(completionSecret);
    expect(serializedEvent).not.toContain("test-only-secret");
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        failureCode: "PROVIDER_RESPONSE_INVALID",
        usage: {
          inputTokens: 333,
          inputStatus: "reported",
          outputTokens: 128,
          outputStatus: "reported",
          promptTokenDifference: null,
        },
      }),
    );
  });

  it("bounds tokenizer worker time and output", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "promptlab-tokenizer-worker-"),
    );
    directories.push(directory);
    const slowWorker = join(directory, "slow.py");
    const noisyWorker = join(directory, "noisy.py");
    await writeFile(slowWorker, "import time\ntime.sleep(5)\n");
    await writeFile(noisyWorker, "import sys\nsys.stdout.write('x' * 8192)\n");
    const request = {
      tokenizerPath: directory,
      messages: [{ role: "user", content: "unicode 日本語" }],
    };

    await expect(
      runCampusTokenizerWorker(request, undefined, {
        workerPath: slowWorker,
        timeoutMs: 30,
      }),
    ).resolves.toMatchObject({
      status: "unavailable",
      reasonCode: "TOKENIZER_TIMEOUT",
    });
    await expect(
      runCampusTokenizerWorker(request, undefined, { workerPath: noisyWorker }),
    ).resolves.toMatchObject({
      status: "unavailable",
      reasonCode: "TOKENIZER_OUTPUT_TOO_LARGE",
    });
    expect(CAMPUS_TOKENIZER_WORKER_TIMEOUT_MS).toBe(15_000);
  });

  it("ignores telemetry callback failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200 },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      tokenAccounting: { mode: "off" },
    });
    await expect(
      provider.complete(qwenRequest, {
        onTelemetry: () => {
          throw new Error("telemetry sink down");
        },
      }),
    ).resolves.toMatchObject({ text: "ok" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("exposes the tokenizer-unavailable provider error as a safe typed failure", () => {
    const error = new ProviderRequestError(
      "PROVIDER_REQUEST_LIMIT",
      "The required local Qwen tokenizer is unavailable",
    );
    expect(error.code).toBe("PROVIDER_REQUEST_LIMIT");
    expect(error.message).not.toContain("test-only-secret");
  });
});
