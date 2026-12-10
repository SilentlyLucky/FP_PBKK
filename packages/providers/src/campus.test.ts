import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  CAMPUS_CHAT_COMPLETIONS_ENDPOINT,
  CampusChatProvider,
  DEFAULT_CAMPUS_OPTIMIZER_TIMEOUT_MS,
  DEFAULT_CAMPUS_PROVIDER_LIMITS,
  ProviderRequestError,
  campusConfigurationFromEnvironment,
  campusProviderLimitsFromEnvironment,
  campusProviderFromEnvironment,
  campusAdmissionDirectoryFromEnvironment,
  campusOptimizerTimeoutMsFromEnvironment,
  estimateCampusPromptTokenUpperBoundFromUtf8Bytes,
} from "./campus.js";
import { acquireCampusSharedAdmission } from "./campus-shared-admission.js";

const request = {
  model: "qwen3:14b",
  purpose: "optimizer" as const,
  messages: [{ role: "user" as const, content: "hello" }],
};

function successfulStreamResponse(): Response {
  const streamEvent = `data: ${JSON.stringify({
    choices: [{ delta: { content: "ready" }, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`;
  return new Response(streamEvent, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("campus chat provider", () => {
  it("uses only the authorized endpoint, sends one request, and maps missing metrics as unknown", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: "response-1",
            model: "campus-qwen-alias",
            choices: [{ message: { content: "ready" } }],
            usage: { prompt_tokens: 4, completion_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    const result = await provider.complete(request);
    const [url, init] = fetchImpl.mock.calls[0]!;

    expect(url).toBe(CAMPUS_CHAT_COMPLETIONS_ENDPOINT);
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer test-only-secret",
    });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("think");
    expect(JSON.parse(String(init?.body))).not.toHaveProperty(
      "reasoning_effort",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.responseModel).toBe("campus-qwen-alias");
    expect(result.usage.inputTokens).toMatchObject({
      status: "reported",
      value: 4,
    });
    expect(result.usage.cacheReadTokens.status).toBe("unknown");
    expect(result.usage.completeness).toBe("partial");
  });

  it("revalidates queued request scope after admission and before vendor fetch", async () => {
    let releaseFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolveResponse) => {
      releaseFirstResponse = resolveResponse;
    });
    const fetchImpl = vi.fn<typeof fetch>();
    fetchImpl.mockImplementationOnce(async () => firstResponse);
    fetchImpl.mockImplementation(async () => successfulStreamResponse());
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxConcurrentRequests: 1, maxQueuedRequests: 1 },
    });

    const activeRequest = provider.completeStreaming(request);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());

    let sourceManifestCurrent = true;
    const beforeRequest = vi.fn(async () => {
      if (!sourceManifestCurrent) {
        throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
      }
    });
    const onRequestStart = vi.fn();
    const queuedRequest = provider.completeStreaming(request, {
      beforeRequest,
      onRequestStart,
    });
    sourceManifestCurrent = false;

    expect(beforeRequest).not.toHaveBeenCalled();
    releaseFirstResponse(successfulStreamResponse());

    await expect(activeRequest).resolves.toMatchObject({ text: "ready" });
    await expect(queuedRequest).rejects.toThrow(
      "WORKSPACE_SOURCE_MANIFEST_CHANGED",
    );
    expect(beforeRequest).toHaveBeenCalledOnce();
    expect(onRequestStart).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    "complete",
    "completeStreaming",
    "streamCapabilityProbe",
    "probeToolCall",
  ] as const)("runs request hooks before the %s fetch", async (method) => {
    const order: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      order.push("fetch");
      if (method === "completeStreaming" || method === "streamCapabilityProbe")
        return successfulStreamResponse();
      if (method === "probeToolCall") {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: "promptlab_capability_probe",
                        arguments:
                          '{"confirmation":"PROMPTLAB TOOL CALL READY"}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
        { status: 200 },
      );
    });
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });
    const beforeRequest = vi.fn(async () => {
      order.push("before_request");
    });
    const onRequestStart = vi.fn(() => {
      order.push("request_start");
    });

    await provider[method](request, {
      beforeRequest,
      onRequestStart,
    });

    expect(order).toEqual(["before_request", "request_start", "fetch"]);
    const serializedRequest = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(serializedRequest).not.toHaveProperty("beforeRequest");
    expect(serializedRequest).not.toHaveProperty("onRequestStart");
  });

  it("releases inference admission when the egress hook rejects", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
          { status: 200 },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxConcurrentRequests: 1, maxQueuedRequests: 0 },
    });

    await expect(
      provider.completeStreaming(request, {
        beforeRequest: async () => {
          throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
        },
      }),
    ).rejects.toThrow("WORKSPACE_SOURCE_MANIFEST_CHANGED");
    await expect(provider.complete(request)).resolves.toMatchObject({
      text: "ready",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("times out an unresolved egress hook and releases inference admission", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
          { status: 200 },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 30,
      fetchImpl,
      limits: { maxConcurrentRequests: 1, maxQueuedRequests: 0 },
    });
    let hookStarted = false;

    await expect(
      provider.completeStreaming(request, {
        beforeRequest: () => {
          hookStarted = true;
          return new Promise<void>(() => undefined);
        },
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(hookStarted).toBe(true);
    await expect(provider.complete(request)).resolves.toMatchObject({
      text: "ready",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not fetch when cancellation occurs during the egress hook", async () => {
    let releaseCheck!: () => void;
    let notifyCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolveStarted) => {
      notifyCheckStarted = resolveStarted;
    });
    const check = new Promise<void>((resolveCheck) => {
      releaseCheck = resolveCheck;
    });
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
          { status: 200 },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxConcurrentRequests: 1, maxQueuedRequests: 0 },
    });
    const controller = new AbortController();
    const pendingRequest = provider.completeStreaming(request, {
      signal: controller.signal,
      beforeRequest: async () => {
        notifyCheckStarted();
        await check;
      },
    });

    await checkStarted;
    controller.abort(new DOMException("Aborted", "AbortError"));
    await expect(pendingRequest).rejects.toMatchObject({
      code: "PROVIDER_ABORTED",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    releaseCheck();
    await expect(provider.complete(request)).resolves.toMatchObject({
      text: "ready",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("counts Unicode with a UTF-8 byte upper bound and message framing", () => {
    const asciiEstimate = estimateCampusPromptTokenUpperBoundFromUtf8Bytes([
      { role: "user", content: "a" },
    ]);
    const unicodeEstimate = estimateCampusPromptTokenUpperBoundFromUtf8Bytes([
      { role: "user", content: "💡" },
    ]);

    expect(unicodeEstimate).toBe(asciiEstimate + 3);
    expect(asciiEstimate).toBeGreaterThan(1);
  });

  it("rejects a combined Qwen prompt, output, and reserve over-budget before fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const limits = {
      qwenContextWindowTokens: 600,
      qwenInputTokenBudget: 500,
      qwenOutputTokenBudget: 400,
      qwenReserveTokens: 100,
    };
    const content = "x".repeat(250);
    const maxOutputTokens = 250;
    const promptUpperBound = estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
      [{ role: "user", content }],
      { model: request.model, max_tokens: maxOutputTokens, stream: false },
    );
    expect(promptUpperBound).toBeLessThan(limits.qwenInputTokenBudget);
    expect(
      promptUpperBound + maxOutputTokens + limits.qwenReserveTokens,
    ).toBeGreaterThan(limits.qwenContextWindowTokens);

    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits,
    });

    await expect(
      provider.complete({
        ...request,
        messages: [{ role: "user", content }],
        maxOutputTokens,
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_REQUEST_LIMIT",
      message: expect.stringContaining("context budget"),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows a larger explicit Qwen output when its combined context budget fits", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
          { status: 200 },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    await provider.complete({ ...request, maxOutputTokens: 4_000 });

    expect(
      JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)),
    ).toMatchObject({
      max_tokens: 4_000,
    });
    expect(DEFAULT_CAMPUS_PROVIDER_LIMITS.qwenOutputTokenBudget).toBe(8_000);
  });

  it("caps streamed success bodies without Content-Length before JSON parsing", async () => {
    let canceled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(80));
        controller.enqueue(new Uint8Array(80));
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(responseBody, { status: 200 });
    expect(response.headers.get("content-length")).toBeNull();
    const fetchImpl = vi.fn<typeof fetch>(async () => response);
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxResponseBytes: 100, maxErrorResponseBytes: 50 },
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
      message: expect.stringContaining("100-byte safety limit"),
    });
    expect(canceled).toBe(true);
  });

  it("caps oversized SSE chunks before decoding and parsing events", async () => {
    let canceled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${"x".repeat(120)}\n\n`),
        );
      },
      cancel() {
        canceled = true;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(responseBody, { status: 200 }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxResponseBytes: 64, maxErrorResponseBytes: 32 },
    });

    await expect(provider.completeStreaming(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
      diagnostics: { responseStatus: 200 },
    });
    expect(canceled).toBe(true);
  });

  it("rejects an oversized declared body before reading it", async () => {
    let canceled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(responseBody, {
          status: 200,
          headers: { "content-length": "101" },
        }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 1_000,
      fetchImpl,
      limits: { maxResponseBytes: 100 },
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });
    expect(canceled).toBe(true);
  });

  it("caps streamed HTTP error bodies without Content-Length", async () => {
    let canceled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16));
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(responseBody, { status: 502 });
    expect(response.headers.get("content-length")).toBeNull();
    const fetchImpl = vi.fn<typeof fetch>(async () => response);
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits: { maxResponseBytes: 100, maxErrorResponseBytes: 24 },
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
      message: expect.stringContaining("24-byte safety limit"),
    });
    expect(canceled).toBe(true);
  });

  it("does not wait forever when an oversized response body cancel never settles", async () => {
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32));
      },
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(responseBody),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 1_000,
      fetchImpl,
      limits: { maxResponseBytes: 16 },
    });
    const startedAt = performance.now();

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });

    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("serializes chat calls across processes through the shared admission directory", async () => {
    const admissionDirectory = mkdtempSync(
      resolve(tmpdir(), "campus-admission-"),
    );
    const helperUrl = pathToFileURL(
      resolve("packages/providers/src/campus-shared-admission.ts"),
    ).href;
    const source = `void (async () => {
      const { acquireCampusSharedAdmission } = await import(${JSON.stringify(helperUrl)});
      const release = await acquireCampusSharedAdmission(
        process.env.CAMPUS_ADMISSION_TEST_DIR,
        2_000,
        new AbortController().signal,
      );
      process.stdout.write("LEASED\\n");
      await new Promise((resolve) => setTimeout(resolve, 400));
      release();
    })().catch((error) => { console.error(error); process.exitCode = 1; });`;
    const child = spawn(resolve("node_modules/.bin/tsx"), ["--eval", source], {
      cwd: process.cwd(),
      env: { ...process.env, CAMPUS_ADMISSION_TEST_DIR: admissionDirectory },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      await new Promise<void>((resolvePromise, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Child did not acquire the lease: ${stderr}`)),
          3_000,
        );
        const check = () => {
          if (stdout.includes("LEASED")) {
            clearTimeout(timer);
            resolvePromise();
          }
        };
        child.stdout.on("data", check);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("exit", (code) => {
          if (!stdout.includes("LEASED")) {
            clearTimeout(timer);
            reject(new Error(`Child exited ${code} before leasing: ${stderr}`));
          }
        });
        check();
      });

      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { content: "parent" } }] }),
            { status: 200 },
          ),
      );
      const provider = new CampusChatProvider({
        apiKey: "test-only-secret",
        timeoutMs: 2_000,
        admissionDirectory,
        fetchImpl,
      });
      const pending = provider.complete(request);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 75));
      expect(fetchImpl).not.toHaveBeenCalled();
      await new Promise<void>((resolvePromise, reject) => {
        child.once("exit", (code) =>
          code === 0
            ? resolvePromise()
            : reject(new Error(`Child exited ${code}: ${stderr}`)),
        );
      });
      await expect(pending).resolves.toMatchObject({ text: "parent" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      if (child.exitCode === null) child.kill();
      rmSync(admissionDirectory, { recursive: true, force: true });
    }
  });

  it("removes no shared lease for an aborted waiter and leaves the holder lease intact", async () => {
    const admissionDirectory = mkdtempSync(
      resolve(tmpdir(), "campus-abort-admission-"),
    );
    const holder = await acquireCampusSharedAdmission(
      admissionDirectory,
      1_000,
      new AbortController().signal,
    );
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 1_000,
      admissionDirectory,
      fetchImpl,
    });
    const pending = provider.complete(request, { signal: controller.signal });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "PROVIDER_ABORTED" });
    expect(readdirSync(admissionDirectory)).toEqual(["campus-inference.lock"]);
    holder();
    expect(readdirSync(admissionDirectory)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    rmSync(admissionDirectory, { recursive: true, force: true });
  });

  it("recovers an expired lease and protects the replacement owner token", async () => {
    const admissionDirectory = mkdtempSync(
      resolve(tmpdir(), "campus-stale-admission-"),
    );
    const firstRelease = await acquireCampusSharedAdmission(
      admissionDirectory,
      1_000,
      new AbortController().signal,
    );
    const lockPath = join(admissionDirectory, "campus-inference.lock");
    const ownerPath = join(lockPath, "owner.json");
    const staleOwner = JSON.parse(readFileSync(ownerPath, "utf8")) as {
      ownerToken: string;
    };
    writeFileSync(
      ownerPath,
      JSON.stringify({
        ownerToken: staleOwner.ownerToken,
        expiresAt: Date.now() - 1,
      }),
    );

    const replacementRelease = await acquireCampusSharedAdmission(
      admissionDirectory,
      1_000,
      new AbortController().signal,
    );
    const replacementOwner = JSON.parse(readFileSync(ownerPath, "utf8")) as {
      ownerToken: string;
    };
    expect(replacementOwner.ownerToken).not.toBe(staleOwner.ownerToken);
    firstRelease();
    expect(readdirSync(admissionDirectory)).toEqual(["campus-inference.lock"]);
    replacementRelease();
    expect(readdirSync(admissionDirectory)).toEqual([]);
    rmSync(admissionDirectory, { recursive: true, force: true });
  });

  it("fails closed when configured shared admission storage is unavailable", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "campus-bad-admission-"));
    const admissionFile = join(root, "not-a-directory");
    writeFileSync(admissionFile, "");
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      admissionDirectory: admissionFile,
      fetchImpl,
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_CAPACITY_EXCEEDED",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    rmSync(root, { recursive: true, force: true });
  });

  it("derives shared admission beside the provider ledger and honors explicit override", () => {
    expect(
      campusAdmissionDirectoryFromEnvironment({
        PROMPTLAB_PROVIDER_LEDGER_PATH:
          "/var/lib/promptlab/provider-ledger/PROVIDER_SMOKE_LEDGER.json",
      } as NodeJS.ProcessEnv),
    ).toBe("/var/lib/promptlab/provider-ledger/campus-admission");
    expect(
      campusAdmissionDirectoryFromEnvironment({
        PROMPTLAB_PROVIDER_LEDGER_PATH: "/tmp/ledger.json",
        PROMPTLAB_CAMPUS_ADMISSION_DIR: "/shared/campus",
      } as NodeJS.ProcessEnv),
    ).toBe("/shared/campus");
    expect(
      campusAdmissionDirectoryFromEnvironment({} as NodeJS.ProcessEnv),
    ).toBeNull();
  });

  it("bounds one process-wide inference queue and removes an aborted queued request", async () => {
    let startedFirst!: () => void;
    let resolveFirst!: (response: Response) => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (fetchImpl.mock.calls.length === 1) {
        startedFirst();
        return firstResponse;
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
        { status: 200 },
      );
    });
    const limits = { maxConcurrentRequests: 1, maxQueuedRequests: 1 };
    const firstProvider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits,
    });
    const secondProvider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
      limits,
    });

    const firstRequest = firstProvider.complete(request);
    await firstStarted;
    const controller = new AbortController();
    const queuedRequest = secondProvider.complete(request, {
      signal: controller.signal,
    });
    const rejectedRequest = firstProvider.complete(request);
    await expect(rejectedRequest).rejects.toMatchObject({
      code: "PROVIDER_CAPACITY_EXCEEDED",
    });
    controller.abort();
    await expect(queuedRequest).rejects.toMatchObject({
      code: "PROVIDER_ABORTED",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    resolveFirst(
      new Response(
        JSON.stringify({ choices: [{ message: { content: "ready" } }] }),
        { status: 200 },
      ),
    );
    await expect(firstRequest).resolves.toMatchObject({ text: "ready" });
    await expect(secondProvider.complete(request)).resolves.toMatchObject({
      text: "ready",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("sends think:false only when a bounded completion probe opts in", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            model: "campus-qwen-alias",
            choices: [{ message: { content: "ready" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      disableThinking: true,
      fetchImpl,
    });

    await provider.complete(request);

    const [, init] = fetchImpl.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      think: false,
      reasoning_effort: "none",
    });
  });

  it("applies the opt-in think:false setting to bounded streaming and tool probes", async () => {
    const streamEvent = `data: ${JSON.stringify({
      model: "campus-qwen-alias",
      choices: [
        {
          delta: { content: '{"answer":"ready"}' },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    })}\n\ndata: [DONE]\n\n`;
    const streamFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(streamEvent, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const streamProvider = new CampusChatProvider({
      apiKey: "test-only-secret",
      disableThinking: true,
      fetchImpl: streamFetch,
    });
    const streamResult = await streamProvider.streamCapabilityProbe(request);
    const [, streamInit] = streamFetch.mock.calls[0]!;

    expect(streamResult.text).toBe('{"answer":"ready"}');
    expect(JSON.parse(String(streamInit?.body))).toMatchObject({
      think: false,
    });

    const toolFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            model: "campus-qwen-alias",
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      type: "function",
                      function: {
                        name: "promptlab_capability_probe",
                        arguments:
                          '{"confirmation":"PROMPTLAB TOOL CALL READY"}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const toolProvider = new CampusChatProvider({
      apiKey: "test-only-secret",
      disableThinking: true,
      fetchImpl: toolFetch,
    });

    await expect(toolProvider.probeToolCall(request)).resolves.toBe(true);

    const [, toolInit] = toolFetch.mock.calls[0]!;
    expect(JSON.parse(String(toolInit?.body))).toMatchObject({
      think: false,
    });
  });

  it("does not create a campus provider without both credential and confirmed model", () => {
    expect(campusProviderFromEnvironment({} as NodeJS.ProcessEnv)).toBeNull();
    expect(
      campusProviderFromEnvironment({
        PROMPTLAB_CAMPUS_API_KEY: "x",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
  });

  it("maps invalid credentials safely and makes no retry", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response("authorization=should-not-leak", { status: 401 }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    let failure: unknown;
    try {
      await provider.complete(request);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      name: "ProviderRequestError",
      code: "AUTH_REQUIRED",
    });
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain("test-only-secret");
    expect((failure as Error).message).not.toContain("should-not-leak");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a transport failure from an HTTP response without leaking details", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed", {
        cause: { code: "ECONNRESET", message: "private detail" },
      });
    });
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    let failure: unknown;
    try {
      await provider.complete(request);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: "PROVIDER_TRANSPORT_ERROR",
      diagnostics: {
        phase: "request_headers",
        elapsedMs: expect.any(Number),
        transportCode: "ECONNRESET",
      },
    });
    expect((failure as Error).message).not.toContain("fetch failed");
    expect((failure as Error).message).not.toContain("private detail");
    expect((failure as Error).message).not.toContain("test-only-secret");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("preserves upstream HTTP status and elapsed time without exposing the response body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response("private gateway diagnostic", { status: 504 }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    let failure: unknown;
    try {
      await provider.complete(request);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: "PROVIDER_HTTP_ERROR",
      message: "Campus gateway returned HTTP 504",
      diagnostics: {
        phase: "response_body",
        responseStatus: 504,
        elapsedMs: expect.any(Number),
        responseHeadersMs: expect.any(Number),
      },
    });
    expect((failure as Error).message).not.toContain(
      "private gateway diagnostic",
    );
    expect((failure as Error).message).not.toContain("test-only-secret");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["", "  \n  "])(
    "rejects a successful response with blank visible content (%j)",
    async (content) => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              model: "qwen3:14b",
              choices: [{ message: { content }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );
      const provider = new CampusChatProvider({
        apiKey: "test-only-secret",
        fetchImpl,
      });

      await expect(provider.complete(request)).rejects.toMatchObject({
        code: "PROVIDER_RESPONSE_INVALID",
        diagnostics: {
          responseStatus: 200,
          elapsedMs: expect.any(Number),
          outputEmpty: true,
        },
      });
    },
  );

  it("rejects output truncated by the provider token limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            model: "qwen3:14b",
            choices: [
              { message: { content: '{"answer":' }, finish_reason: "length" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_INVALID",
      message:
        "Campus gateway response was truncated at the output token limit",
      diagnostics: {
        responseStatus: 200,
        elapsedMs: expect.any(Number),
        outputTruncated: true,
      },
    });
  });

  it("rejects blank credentials before making a request", () => {
    expect(() => new CampusChatProvider({ apiKey: "  " })).toThrow(
      ProviderRequestError,
    );
  });

  it("uses a longer configurable timeout for optimizer requests", () => {
    expect(
      campusOptimizerTimeoutMsFromEnvironment({} as NodeJS.ProcessEnv),
    ).toBe(DEFAULT_CAMPUS_OPTIMIZER_TIMEOUT_MS);
    expect(
      campusOptimizerTimeoutMsFromEnvironment({
        PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS: "120000",
      } as NodeJS.ProcessEnv),
    ).toBe(120_000);
    expect(() =>
      campusOptimizerTimeoutMsFromEnvironment({
        PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS: "150001",
      } as NodeJS.ProcessEnv),
    ).toThrow("CAMPUS_OPTIMIZER_TIMEOUT_INVALID");
  });

  it("passes the configured timeout through the worker provider factory", () => {
    const configuration = campusConfigurationFromEnvironment({
      PROMPTLAB_CAMPUS_API_KEY: "test-only-secret",
      PROMPTLAB_CAMPUS_MODEL: "qwen3:14b",
      PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS: "120000",
    } as NodeJS.ProcessEnv);
    expect(configuration).toEqual({
      apiKey: "test-only-secret",
      requestedModel: "qwen3:14b",
      timeoutMs: 120_000,
      limits: DEFAULT_CAMPUS_PROVIDER_LIMITS,
    });
  });

  it("accepts bounded provider limits from environment", () => {
    expect(
      campusProviderLimitsFromEnvironment({
        PROMPTLAB_CAMPUS_MAX_RESPONSE_BYTES: "1024",
        PROMPTLAB_CAMPUS_MAX_ERROR_RESPONSE_BYTES: "512",
        PROMPTLAB_CAMPUS_MAX_CONCURRENT_REQUESTS: "2",
        PROMPTLAB_CAMPUS_MAX_QUEUED_REQUESTS: "3",
        PROMPTLAB_CAMPUS_QWEN_CONTEXT_WINDOW_TOKENS: "4096",
        PROMPTLAB_CAMPUS_QWEN_INPUT_TOKEN_BUDGET: "2048",
        PROMPTLAB_CAMPUS_QWEN_OUTPUT_TOKEN_BUDGET: "1024",
        PROMPTLAB_CAMPUS_QWEN_RESERVE_TOKENS: "1024",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      maxResponseBytes: 1024,
      maxErrorResponseBytes: 512,
      maxConcurrentRequests: 2,
      maxQueuedRequests: 3,
      qwenContextWindowTokens: 4096,
      qwenInputTokenBudget: 2048,
      qwenOutputTokenBudget: 1024,
      qwenReserveTokens: 1024,
    });
    expect(
      campusProviderLimitsFromEnvironment({
        PROMPTLAB_CAMPUS_MAX_RESPONSE_BYTES: "1024",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      maxResponseBytes: 1024,
      maxErrorResponseBytes: 1024,
    });
  });

  it("times out a pending request at the configured limit without retry", async () => {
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
          if (signal.aborted) reject(new DOMException("Aborted", "AbortError"));
        }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 10,
      fetchImpl,
    });

    await expect(provider.complete(request)).rejects.toMatchObject({
      code: "PROVIDER_TIMEOUT",
      diagnostics: {
        phase: "request_headers",
        elapsedMs: expect.any(Number),
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records whether a streaming timeout happened before response headers", async () => {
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
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 15,
      fetchImpl,
    });

    await expect(provider.streamCapabilityProbe(request)).rejects.toMatchObject(
      {
        code: "PROVIDER_TIMEOUT",
        diagnostics: {
          phase: "request_headers",
          elapsedMs: expect.any(Number),
        },
      },
    );
  });

  it("records a finished stream choice when the gateway never terminates the SSE body", async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"model":"qwen3:14b","choices":[{"delta":{"content":"{\\"answer\\":\\"ok\\"}"},"finish_reason":"stop"}]}\n\n',
              ),
            );
            if (signal instanceof AbortSignal) {
              signal.addEventListener(
                "abort",
                () =>
                  controller.error(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            }
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 15,
      fetchImpl,
    });

    await expect(provider.streamCapabilityProbe(request)).rejects.toMatchObject(
      {
        code: "PROVIDER_TIMEOUT",
        diagnostics: {
          phase: "response_body",
          responseStatus: 200,
          responseHeadersMs: expect.any(Number),
          firstChunkMs: expect.any(Number),
          finishReasonSeen: true,
          doneMarkerSeen: false,
        },
      },
    );
  });

  it("preserves cancellation when the configured provider timeout is longer", async () => {
    const controller = new AbortController();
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
          if (signal.aborted) reject(new DOMException("Aborted", "AbortError"));
        }),
    );
    const provider = new CampusChatProvider({
      apiKey: "test-only-secret",
      timeoutMs: 60_000,
      fetchImpl,
    });

    const pending = provider.complete(request, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "PROVIDER_ABORTED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
