import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ChatCompletionRequestSchema,
  ProviderCompletionSchema,
  type ChatCompletionRequest,
  type ChatCompletionRequestInput,
  type ProviderCompletion,
} from "@promptlab/contracts";

import { ApiModelProviderError } from "./api-model-provider.js";
import {
  claudeCliAuthDirectoryFromEnvironment,
  claudeCliLoginPresent,
} from "./claude-cli-login.js";

/**
 * Claude Code CLI (`claude -p`) as a text-only optimizer provider.
 *
 * Every call runs in a fresh temporary HOME with all built-in tools, MCP
 * servers, slash commands, settings files and session persistence disabled,
 * so the CLI behaves as a plain model call. The system prompt PromptLab sends
 * replaces Claude Code's own coding-agent prompt. Errors reuse
 * `ApiModelProviderError` so worker failure handling stays identical to the
 * API optimizer path.
 */

export const CLAUDE_CLI_ENVIRONMENT_NAMES = {
  token: "PROMPTLAB_CLAUDE_CLI_OAUTH_TOKEN",
  model: "PROMPTLAB_CLAUDE_CLI_MODEL",
  models: "PROMPTLAB_CLAUDE_CLI_MODELS",
  timeoutMs: "PROMPTLAB_CLAUDE_CLI_TIMEOUT_MS",
  binary: "PROMPTLAB_CLAUDE_CLI_PATH",
  maxConcurrent: "PROMPTLAB_CLAUDE_CLI_MAX_CONCURRENT",
} as const;

export const CLAUDE_CLI_ENDPOINT_LABEL = "Claude Code CLI";
export const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 150_000;
export const DEFAULT_CLAUDE_CLI_MAX_CONCURRENT = 2;
const MAX_CLAUDE_CLI_TIMEOUT_MS = 900_000;
const MAX_CLAUDE_CLI_CONCURRENT = 8;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_VISIBLE_TEXT_LENGTH = 100_000;
const KILL_GRACE_MS = 3_000;
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant.";
/** Network settings a CLI child may need; nothing else leaks from the parent. */
const PASSTHROUGH_ENVIRONMENT = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
] as const;

export type ClaudeCliConfigurationError =
  | "INVALID_DEFAULT_MODEL"
  | "INVALID_MODEL_ALLOW_LIST"
  | "DEFAULT_MODEL_NOT_ALLOWED";

/** Safe environment metadata; deliberately has no token field. */
export interface ClaudeCliEnvironmentStatus {
  readonly keyConfigured: boolean;
  readonly defaultModel: string | null;
  /** `null` means no allow-list was configured. */
  readonly allowedModels: readonly string[] | null;
  readonly modelIds: readonly string[];
  readonly configurationError: ClaudeCliConfigurationError | null;
}

export type ClaudeCliCredential =
  /** Subscription login made from the PromptLab UI (`claude auth login`). */
  | { readonly kind: "config_directory"; readonly path: string }
  /** Long-lived token from `claude setup-token` (subscription login). */
  | { readonly kind: "oauth_token"; readonly token: string }
  /** An existing logged-in HOME, for local development checks only. */
  | { readonly kind: "home_directory"; readonly path: string };

export interface ClaudeCliProviderOptions {
  readonly credential: ClaudeCliCredential;
  readonly binaryPath?: string;
  readonly timeoutMs?: number;
  readonly allowedModels?: readonly string[] | null;
  readonly maxConcurrent?: number;
}

/** Effort levels the Claude Code CLI accepts (`--effort`). */
export const CLAUDE_CLI_EFFORT_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const CLAUDE_CLI_TARGET_MAX_OUTPUT_TOKENS = 32_000;
const TARGET_SYSTEM_PROMPT =
  "You are Claude, a helpful AI assistant. Answer the user's request directly.";

export interface ClaudeCliTargetTurnInput {
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly text: string;
  readonly timeoutMs?: number;
}

interface CliCall {
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly effort: string | null;
  readonly timeoutMs: number;
}

export interface ClaudeCliRequestOptions {
  readonly signal?: AbortSignal;
  readonly beforeRequest?: () => void | Promise<void>;
  readonly onRequestStart?: () => void;
}

function isSafeModelId(value: string): boolean {
  return (
    value.length <= 200 && SAFE_MODEL_ID.test(value) && !value.includes("..")
  );
}

function environmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function parseModelList(raw: string | undefined): {
  readonly models: readonly string[] | null;
  readonly invalid: boolean;
} {
  if (!raw) return { models: null, invalid: false };
  const entries = raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (entries.length === 0) return { models: null, invalid: false };
  return {
    models: [...new Set(entries.filter(isSafeModelId))],
    invalid: entries.some((model) => !isSafeModelId(model)),
  };
}

function boundedInteger(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= max
    ? value
    : fallback;
}

export function claudeCliStatusFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeCliEnvironmentStatus {
  const names = CLAUDE_CLI_ENVIRONMENT_NAMES;
  const rawDefault = environmentValue(env, names.model);
  const defaultModel =
    rawDefault && isSafeModelId(rawDefault) ? rawDefault : null;
  const parsed = parseModelList(environmentValue(env, names.models));
  const configurationError: ClaudeCliConfigurationError | null =
    rawDefault && !defaultModel
      ? "INVALID_DEFAULT_MODEL"
      : parsed.invalid
        ? "INVALID_MODEL_ALLOW_LIST"
        : defaultModel && parsed.models && !parsed.models.includes(defaultModel)
          ? "DEFAULT_MODEL_NOT_ALLOWED"
          : null;
  return {
    keyConfigured:
      claudeCliLoginPresent(claudeCliAuthDirectoryFromEnvironment(env)) ||
      Boolean(environmentValue(env, names.token)),
    defaultModel,
    allowedModels: parsed.models,
    modelIds: parsed.models ?? (defaultModel ? [defaultModel] : []),
    configurationError,
  };
}

export function claudeCliTokenFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return environmentValue(env, CLAUDE_CLI_ENVIRONMENT_NAMES.token) ?? null;
}

/** The UI login wins over an env token, so logging in needs no env edit. */
export function claudeCliCredentialFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeCliCredential | null {
  const authDirectory = claudeCliAuthDirectoryFromEnvironment(env);
  if (authDirectory && claudeCliLoginPresent(authDirectory)) {
    return { kind: "config_directory", path: authDirectory };
  }
  const token = claudeCliTokenFromEnvironment(env);
  return token ? { kind: "oauth_token", token } : null;
}

export function claudeCliProviderFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeCliProvider | null {
  const credential = claudeCliCredentialFromEnvironment(env);
  const status = claudeCliStatusFromEnvironment(env);
  if (!credential || status.configurationError) return null;
  const binaryPath = environmentValue(env, CLAUDE_CLI_ENVIRONMENT_NAMES.binary);
  return new ClaudeCliProvider({
    credential,
    allowedModels: status.allowedModels,
    timeoutMs: boundedInteger(
      environmentValue(env, CLAUDE_CLI_ENVIRONMENT_NAMES.timeoutMs),
      DEFAULT_CLAUDE_CLI_TIMEOUT_MS,
      MAX_CLAUDE_CLI_TIMEOUT_MS,
    ),
    maxConcurrent: boundedInteger(
      environmentValue(env, CLAUDE_CLI_ENVIRONMENT_NAMES.maxConcurrent),
      DEFAULT_CLAUDE_CLI_MAX_CONCURRENT,
      MAX_CLAUDE_CLI_CONCURRENT,
    ),
    ...(binaryPath ? { binaryPath } : {}),
  });
}

/** Renders the chat into one system prompt and one stdin prompt. */
export function claudeCliPromptParts(request: ChatCompletionRequest): {
  readonly systemPrompt: string;
  readonly prompt: string;
} {
  const system = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .filter((content) => content.trim().length > 0);
  const turns = request.messages.filter((message) => message.role !== "system");
  const systemPrompt = system.length
    ? system.join("\n\n")
    : DEFAULT_SYSTEM_PROMPT;
  const last = turns.at(-1);
  if (turns.length === 1 && last?.role === "user") {
    return { systemPrompt, prompt: last.content };
  }
  const history = last?.role === "user" ? turns.slice(0, -1) : turns;
  const rendered = history
    .map(
      (message) =>
        `<message role="${message.role}">\n${message.content}\n</message>`,
    )
    .join("\n");
  const prompt =
    last?.role === "user"
      ? `<conversation_history>\n${rendered}\n</conversation_history>\n\n${last.content}`
      : `<conversation_history>\n${rendered}\n</conversation_history>\n\nContinue the conversation as the assistant.`;
  return { systemPrompt, prompt };
}

class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.waiting.indexOf(start);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(new ApiModelProviderError("REQUEST_ABORTED"));
        };
        const start = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiting.push(start);
      });
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiting.shift()?.();
    };
  }
}

const semaphores = new Map<number, Semaphore>();
function semaphoreFor(limit: number): Semaphore {
  let semaphore = semaphores.get(limit);
  if (!semaphore) {
    semaphore = new Semaphore(limit);
    semaphores.set(limit, semaphore);
  }
  return semaphore;
}

interface ProcessResult {
  readonly stdout: string;
  readonly exitCode: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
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

function safeId(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 300 &&
    /^[A-Za-z0-9._:-]+$/u.test(value)
    ? value
    : null;
}

/** The model that produced most output; the CLI reports usage per model. */
function responseModelFrom(value: unknown): string | null {
  if (!isRecord(value)) return null;
  let best: { model: string; output: number } | null = null;
  for (const [model, usage] of Object.entries(value)) {
    if (!isSafeModelId(model)) continue;
    const output = isRecord(usage) ? (usageNumber(usage.outputTokens) ?? 0) : 0;
    if (!best || output > best.output) best = { model, output };
  }
  return best?.model ?? null;
}

function errorFromResult(
  result: Record<string, unknown>,
): ApiModelProviderError {
  const status = result.api_error_status;
  if (typeof status === "number" && Number.isSafeInteger(status)) {
    return new ApiModelProviderError("HTTP_ERROR", status);
  }
  const message = typeof result.result === "string" ? result.result : "";
  if (/not logged in|\/login|authenticat|oauth|credential/iu.test(message)) {
    return new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
  }
  if (
    typeof result.subtype === "string" &&
    result.subtype.startsWith("error_")
  ) {
    return new ApiModelProviderError("RESPONSE_INVALID");
  }
  return new ApiModelProviderError("NETWORK_ERROR");
}

export class ClaudeCliProvider {
  readonly provider = "claude_cli" as const;
  private readonly credential: ClaudeCliCredential;
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly allowedModels: readonly string[] | null;
  private readonly semaphore: Semaphore;

  constructor(options: ClaudeCliProviderOptions) {
    if (
      (options.credential.kind === "oauth_token" &&
        !options.credential.token.trim()) ||
      (options.credential.kind !== "oauth_token" &&
        !options.credential.path.trim())
    ) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS;
    const maxConcurrent =
      options.maxConcurrent ?? DEFAULT_CLAUDE_CLI_MAX_CONCURRENT;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_CLAUDE_CLI_TIMEOUT_MS ||
      !Number.isSafeInteger(maxConcurrent) ||
      maxConcurrent < 1 ||
      maxConcurrent > MAX_CLAUDE_CLI_CONCURRENT
    ) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    this.credential = options.credential;
    this.binaryPath = options.binaryPath ?? "claude";
    this.timeoutMs = timeoutMs;
    this.allowedModels = options.allowedModels ?? null;
    this.semaphore = semaphoreFor(maxConcurrent);
  }

  async complete(
    input: ChatCompletionRequestInput,
    options: ClaudeCliRequestOptions = {},
  ): Promise<ProviderCompletion> {
    const parsed = ChatCompletionRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiModelProviderError("INVALID_REQUEST");
    const request = parsed.data;
    if (
      !isSafeModelId(request.model) ||
      (this.allowedModels !== null &&
        !this.allowedModels.includes(request.model))
    ) {
      throw new ApiModelProviderError("MODEL_NOT_ALLOWED");
    }
    const parts = claudeCliPromptParts(request);
    if (
      Buffer.byteLength(parts.systemPrompt, "utf8") +
        Buffer.byteLength(parts.prompt, "utf8") >
      MAX_REQUEST_BYTES
    ) {
      throw new ApiModelProviderError("REQUEST_TOO_LARGE");
    }
    if (options.signal?.aborted) {
      throw new ApiModelProviderError("REQUEST_ABORTED");
    }
    const release = await this.semaphore.acquire(options.signal);
    try {
      await options.beforeRequest?.();
      if (options.signal?.aborted) {
        throw new ApiModelProviderError("REQUEST_ABORTED");
      }
      return await this.run(
        {
          model: request.model,
          maxOutputTokens: request.maxOutputTokens,
          effort: null,
          timeoutMs: this.timeoutMs,
        },
        parts,
        options,
      );
    } finally {
      release();
    }
  }

  /**
   * Runs one prompt as the main (target) model: the user's prompt text goes
   * in as-is, with a neutral system prompt and the selected effort level.
   */
  async runTarget(
    input: ClaudeCliTargetTurnInput,
    options: ClaudeCliRequestOptions = {},
  ): Promise<ProviderCompletion> {
    if (
      !isSafeModelId(input.model) ||
      (this.allowedModels !== null && !this.allowedModels.includes(input.model))
    ) {
      throw new ApiModelProviderError("MODEL_NOT_ALLOWED");
    }
    if (
      input.reasoningEffort !== null &&
      !(CLAUDE_CLI_EFFORT_LEVELS as readonly string[]).includes(
        input.reasoningEffort,
      )
    ) {
      throw new ApiModelProviderError("INVALID_REQUEST");
    }
    if (!input.text.trim()) throw new ApiModelProviderError("INVALID_REQUEST");
    if (Buffer.byteLength(input.text, "utf8") > MAX_REQUEST_BYTES) {
      throw new ApiModelProviderError("REQUEST_TOO_LARGE");
    }
    if (options.signal?.aborted) {
      throw new ApiModelProviderError("REQUEST_ABORTED");
    }
    const timeoutMs = input.timeoutMs ?? this.timeoutMs;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_CLAUDE_CLI_TIMEOUT_MS
    ) {
      throw new ApiModelProviderError("PROVIDER_CONFIGURATION_INVALID");
    }
    const release = await this.semaphore.acquire(options.signal);
    try {
      await options.beforeRequest?.();
      if (options.signal?.aborted) {
        throw new ApiModelProviderError("REQUEST_ABORTED");
      }
      return await this.run(
        {
          model: input.model,
          maxOutputTokens: CLAUDE_CLI_TARGET_MAX_OUTPUT_TOKENS,
          effort: input.reasoningEffort,
          timeoutMs,
        },
        { systemPrompt: TARGET_SYSTEM_PROMPT, prompt: input.text },
        options,
      );
    } finally {
      release();
    }
  }

  /** The CLI returns one final JSON result; streaming adds nothing here. */
  completeStreaming(
    input: ChatCompletionRequestInput,
    options: ClaudeCliRequestOptions = {},
  ): Promise<ProviderCompletion> {
    return this.complete(input, options);
  }

  private async run(
    call: CliCall,
    parts: { readonly systemPrompt: string; readonly prompt: string },
    options: ClaudeCliRequestOptions,
  ): Promise<ProviderCompletion> {
    const workDirectory = await mkdtemp(join(tmpdir(), "promptlab-claude-"));
    try {
      const systemPromptPath = join(workDirectory, "system-prompt.txt");
      const cwd = join(workDirectory, "cwd");
      await mkdir(cwd, { mode: 0o700 });
      await writeFile(systemPromptPath, parts.systemPrompt, { mode: 0o600 });
      const result = await this.spawnCli(
        call,
        systemPromptPath,
        cwd,
        workDirectory,
        parts.prompt,
        options,
      );
      return this.parseResult(call.model, result);
    } finally {
      await rm(workDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }

  private childEnvironment(
    call: CliCall,
    workDirectory: string,
  ): Record<string, string> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(call.maxOutputTokens),
    };
    // Optimizer calls stay thinking-free; a target turn thinks per its effort.
    if (call.effort === null) env.MAX_THINKING_TOKENS = "0";
    for (const name of PASSTHROUGH_ENVIRONMENT) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    if (this.credential.kind === "oauth_token") {
      env.HOME = workDirectory;
      env.CLAUDE_CONFIG_DIR = join(workDirectory, "config");
      env.CLAUDE_CODE_OAUTH_TOKEN = this.credential.token.trim();
    } else if (this.credential.kind === "config_directory") {
      // Shared login: token refreshes must persist for web and worker.
      env.HOME = workDirectory;
      env.CLAUDE_CONFIG_DIR = this.credential.path;
    } else {
      env.HOME = this.credential.path;
    }
    return env;
  }

  private spawnCli(
    call: CliCall,
    systemPromptPath: string,
    cwd: string,
    workDirectory: string,
    prompt: string,
    options: ClaudeCliRequestOptions,
  ): Promise<ProcessResult> {
    const args = [
      "-p",
      "--output-format",
      "json",
      "--model",
      call.model,
      ...(call.effort ? ["--effort", call.effort] : []),
      "--system-prompt-file",
      systemPromptPath,
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--max-turns",
      "1",
    ];
    return new Promise<ProcessResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let overflow = false;
      const stdout: Buffer[] = [];
      const child = spawn(this.binaryPath, args, {
        cwd,
        // A minimal env on purpose; Next.js typing requires NODE_ENV.
        env: this.childEnvironment(
          call,
          workDirectory,
        ) as unknown as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let killTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, call.timeoutMs);
      const onAbort = () => {
        aborted = true;
        stop();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (error: Error | null, value?: ProcessResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value!);
      };
      child.on("spawn", () => options.onRequestStart?.());
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish(
          new ApiModelProviderError(
            error.code === "ENOENT" || error.code === "EACCES"
              ? "PROVIDER_CONFIGURATION_INVALID"
              : "NETWORK_ERROR",
          ),
        );
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          overflow = true;
          stop();
          return;
        }
        stdout.push(chunk);
      });
      // stderr is drained and discarded: it can echo prompt or account details.
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_STDERR_BYTES) stderrBytes = MAX_STDERR_BYTES;
      });
      child.stdin.on("error", () => {});
      child.on("close", (exitCode) => {
        if (killTimer) clearTimeout(killTimer);
        if (timedOut)
          return finish(new ApiModelProviderError("REQUEST_TIMEOUT"));
        if (aborted)
          return finish(new ApiModelProviderError("REQUEST_ABORTED"));
        if (overflow) {
          return finish(new ApiModelProviderError("RESPONSE_TOO_LARGE"));
        }
        finish(null, {
          stdout: Buffer.concat(stdout).toString("utf8"),
          exitCode,
        });
      });
      child.stdin.end(prompt, "utf8");
    });
  }

  private parseResult(
    requestedModel: string,
    result: ProcessResult,
  ): ProviderCompletion {
    let value: unknown;
    try {
      value = JSON.parse(result.stdout.trim());
    } catch {
      throw new ApiModelProviderError(
        result.exitCode === 0 ? "RESPONSE_INVALID" : "NETWORK_ERROR",
      );
    }
    if (!isRecord(value) || value.type !== "result") {
      throw new ApiModelProviderError("RESPONSE_INVALID");
    }
    if (value.is_error === true || value.subtype !== "success") {
      throw errorFromResult(value);
    }
    const text = typeof value.result === "string" ? value.result : "";
    if (!text.trim()) throw new ApiModelProviderError("RESPONSE_INVALID");
    if (text.length > MAX_VISIBLE_TEXT_LENGTH) {
      throw new ApiModelProviderError("RESPONSE_TOO_LARGE");
    }
    const usage = isRecord(value.usage) ? value.usage : {};
    const now = new Date().toISOString();
    const values = [
      usage.input_tokens,
      usage.output_tokens,
      usage.cache_read_input_tokens,
      usage.cache_creation_input_tokens,
    ].map(usageNumber);
    const present = values.filter((item) => item !== undefined).length;
    const responseId = safeId(value.uuid) ?? safeId(value.session_id);
    const completion = {
      provider: "claude_cli",
      requestedModel,
      responseModel: responseModelFrom(value.modelUsage),
      responseId,
      text,
      observedAt: now,
      usage: {
        // Anthropic reports cache reads and writes outside input_tokens.
        // PromptLab counts every prompt token as input (cache is a subset),
        // matching the OpenAI/Codex convention used by the other providers.
        inputTokens: usageMetric(
          values[0] === undefined
            ? undefined
            : values[0] + (values[2] ?? 0) + (values[3] ?? 0),
          now,
          "Claude CLI input_tokens + cache_read_input_tokens + cache_creation_input_tokens",
          "Claude CLI did not report input token usage",
        ),
        outputTokens: usageMetric(
          usage.output_tokens,
          now,
          "Claude CLI reported output token count",
          "Claude CLI did not report output token usage",
        ),
        cacheReadTokens: usageMetric(
          usage.cache_read_input_tokens,
          now,
          "Claude CLI reported cache read token count",
          "Claude CLI did not report cache read token usage",
        ),
        cacheWriteTokens: usageMetric(
          usage.cache_creation_input_tokens,
          now,
          "Claude CLI reported cache write token count",
          "Claude CLI did not report cache write token usage",
        ),
        completeness:
          present === values.length
            ? "complete"
            : present > 0
              ? "partial"
              : "unknown",
        responseId,
        mapperVersion: "claude-cli-provider-v1",
      },
    };
    try {
      return ProviderCompletionSchema.parse(completion);
    } catch {
      throw new ApiModelProviderError("RESPONSE_INVALID");
    }
  }
}
