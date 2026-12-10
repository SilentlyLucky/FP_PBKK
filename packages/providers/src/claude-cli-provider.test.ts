import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiModelProviderError } from "./api-model-provider.js";
import {
  CLAUDE_CLI_ENVIRONMENT_NAMES,
  ClaudeCliProvider,
  claudeCliPromptParts,
  claudeCliProviderFromEnvironment,
} from "./claude-cli-provider.js";
import {
  claudeCliTargetModels,
  claudeCliTargetVerificationMatches,
  claudeCliTargetVerificationSnapshot,
} from "./claude-cli-target.js";
import {
  optimizerChatProviderFromEnvironment,
  optimizerCredentialFingerprintFromEnvironment,
  optimizerModelIsConfigured,
  optimizerProviderStatusesFromEnvironment,
} from "./optimizer-provider.js";
import {
  providerConnectionMatchesPolicy,
  providerPurposePolicy,
} from "./policy.js";

const TOKEN = "sk-ant-oat01-fixture-token-do-not-leak";

/**
 * A stand-in `claude` executable. It records what it received next to itself
 * and answers according to `mode.json`, so spawn, stdin, the system prompt
 * file and environment filtering are exercised for real.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const mode = JSON.parse(fs.readFileSync(path.join(dir, "mode.json"), "utf8"));
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const systemFile = args[args.indexOf("--system-prompt-file") + 1];
  fs.writeFileSync(
    path.join(dir, "record.json"),
    JSON.stringify({
      args,
      stdin,
      cwd: process.cwd(),
      env: process.env,
      systemPrompt: fs.readFileSync(systemFile, "utf8"),
    }),
  );
  if (mode.sleepMs) return setTimeout(() => {}, mode.sleepMs);
  if (mode.raw !== undefined) return process.stdout.write(mode.raw);
  process.stdout.write(JSON.stringify(mode.result));
});
`;

const success = {
  type: "result",
  subtype: "success",
  is_error: false,
  api_error_status: null,
  result: "Prompt yang lebih baik.",
  session_id: "4577dfb4-9747-420b-a022-55b6b43b9992",
  uuid: "818f374f-c5a3-403c-be65-d1fda179d91e",
  usage: {
    input_tokens: 169,
    output_tokens: 97,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 12,
  },
  modelUsage: {
    "claude-haiku-4-5-20251001": { outputTokens: 3 },
    "claude-sonnet-4-6": { outputTokens: 94 },
  },
};

let directory: string;
let binaryPath: string;

async function setMode(mode: Record<string, unknown>): Promise<void> {
  await writeFile(join(directory, "mode.json"), JSON.stringify(mode));
}

async function readRecord(): Promise<{
  args: string[];
  stdin: string;
  cwd: string;
  env: Record<string, string> & { HOME: string };
  systemPrompt: string;
}> {
  return JSON.parse(await readFile(join(directory, "record.json"), "utf8"));
}

function provider(
  overrides: Partial<ConstructorParameters<typeof ClaudeCliProvider>[0]> = {},
) {
  return new ClaudeCliProvider({
    credential: { kind: "oauth_token", token: TOKEN },
    binaryPath,
    ...overrides,
  });
}

const request = {
  model: "sonnet",
  purpose: "optimizer" as const,
  maxOutputTokens: 256,
  messages: [
    { role: "system" as const, content: "Kamu optimizer prompt." },
    { role: "user" as const, content: "Perbaiki prompt ini." },
  ],
};

async function rejectionOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected rejection");
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "promptlab-claude-cli-test-"));
  binaryPath = join(directory, "claude");
  await writeFile(binaryPath, FAKE_CLI);
  await chmod(binaryPath, 0o755);
  await setMode({ result: success });
});

afterEach(async () => {
  delete process.env.PROMPTLAB_DATABASE_URL;
  await rm(directory, { recursive: true, force: true });
});

describe("ClaudeCliProvider", () => {
  it("runs the CLI as an isolated, tool-free model call", async () => {
    process.env.PROMPTLAB_DATABASE_URL = "postgresql://must-not-leak";
    let started = false;

    const completion = await provider().complete(request, {
      onRequestStart: () => {
        started = true;
      },
    });

    expect(started).toBe(true);
    expect(completion).toMatchObject({
      provider: "claude_cli",
      requestedModel: "sonnet",
      responseModel: "claude-sonnet-4-6",
      responseId: success.uuid,
      text: "Prompt yang lebih baik.",
    });
    // Input counts every prompt token: input + cache read + cache write.
    expect(completion.usage.inputTokens).toMatchObject({
      status: "reported",
      value: 181,
    });
    expect(completion.usage.cacheWriteTokens).toMatchObject({ value: 12 });
    expect(completion.usage.completeness).toBe("complete");

    const record = await readRecord();
    expect(record.stdin).toBe("Perbaiki prompt ini.");
    expect(record.systemPrompt).toBe("Kamu optimizer prompt.");
    expect(record.args).toEqual(
      expect.arrayContaining([
        "-p",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--disable-slash-commands",
      ]),
    );
    expect(record.args[record.args.indexOf("--tools") + 1]).toBe("");
    expect(record.args[record.args.indexOf("--setting-sources") + 1]).toBe("");
    expect(record.args[record.args.indexOf("--model") + 1]).toBe("sonnet");
    expect(record.args.join(" ")).not.toContain("Perbaiki prompt ini.");
    expect(record.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(record.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("256");
    expect(record.env.PROMPTLAB_DATABASE_URL).toBeUndefined();
    expect(record.env.HOME).not.toBe(process.env.HOME);
    expect(record.cwd.startsWith(record.env.HOME)).toBe(true);
    // The temporary HOME, system prompt file and CLI config are removed.
    expect(existsSync(record.env.HOME)).toBe(false);
  });

  it("maps CLI error results to provider errors without leaking text", async () => {
    await setMode({
      result: {
        ...success,
        is_error: true,
        api_error_status: 401,
        result: "Failed to authenticate. API Error: 401",
      },
    });
    const httpError = await rejectionOf(provider().complete(request));
    expect(httpError).toBeInstanceOf(ApiModelProviderError);
    expect(httpError).toMatchObject({
      code: "HTTP_ERROR",
      responseStatus: 401,
    });

    await setMode({
      result: {
        ...success,
        is_error: true,
        api_error_status: null,
        result: "Not logged in · Please run /login",
      },
    });
    expect(await rejectionOf(provider().complete(request))).toMatchObject({
      code: "PROVIDER_CONFIGURATION_INVALID",
    });

    await setMode({ raw: "not json" });
    expect(await rejectionOf(provider().complete(request))).toMatchObject({
      code: "RESPONSE_INVALID",
    });

    await setMode({ result: { ...success, result: "   " } });
    expect(await rejectionOf(provider().complete(request))).toMatchObject({
      code: "RESPONSE_INVALID",
    });
  });

  it("stops the CLI on timeout and on cancellation", async () => {
    await setMode({ sleepMs: 30_000 });
    expect(
      await rejectionOf(provider({ timeoutMs: 300 }).complete(request)),
    ).toMatchObject({ code: "REQUEST_TIMEOUT" });

    const controller = new AbortController();
    const pending = provider().complete(request, {
      signal: controller.signal,
      onRequestStart: () => setTimeout(() => controller.abort(), 100),
    });
    expect(await rejectionOf(pending)).toMatchObject({
      code: "REQUEST_ABORTED",
    });
  });

  it("rejects disallowed models and a missing binary before any output", async () => {
    expect(
      await rejectionOf(
        provider({ allowedModels: ["opus"] }).complete(request),
      ),
    ).toMatchObject({ code: "MODEL_NOT_ALLOWED" });
    expect(existsSync(join(directory, "record.json"))).toBe(false);

    expect(
      await rejectionOf(
        provider({ binaryPath: join(directory, "missing") }).complete(request),
      ),
    ).toMatchObject({ code: "PROVIDER_CONFIGURATION_INVALID" });
  });

  it("renders multi-turn chats as history plus the final user turn", () => {
    const parts = claudeCliPromptParts({
      ...request,
      messages: [
        { role: "system", content: "A" },
        { role: "system", content: "B" },
        { role: "user", content: "pertanyaan 1" },
        { role: "assistant", content: "jawaban 1" },
        { role: "user", content: "pertanyaan 2" },
      ],
    });
    expect(parts.systemPrompt).toBe("A\n\nB");
    expect(parts.prompt).toContain('<message role="user">\npertanyaan 1');
    expect(parts.prompt).toContain('<message role="assistant">\njawaban 1');
    expect(
      parts.prompt.endsWith("</conversation_history>\n\npertanyaan 2"),
    ).toBe(true);
  });
});

describe("Claude CLI optimizer environment", () => {
  const env = {
    PROMPTLAB_CLAUDE_CLI_OAUTH_TOKEN: TOKEN,
    PROMPTLAB_CLAUDE_CLI_MODEL: "sonnet",
    PROMPTLAB_CLAUDE_CLI_MODELS: "sonnet,opus",
  } as NodeJS.ProcessEnv;

  it("exposes safe status and binds verification to the token", () => {
    const status = optimizerProviderStatusesFromEnvironment(env).find(
      (item) => item.provider === "claude_cli",
    );
    expect(status).toEqual({
      provider: "claude_cli",
      keyConfigured: true,
      defaultModel: "sonnet",
      models: ["sonnet", "opus"],
      configurationError: null,
    });
    expect(
      JSON.stringify(optimizerProviderStatusesFromEnvironment(env)),
    ).not.toContain(TOKEN);
    expect(optimizerModelIsConfigured("claude_cli", "opus", env)).toBe(true);
    expect(optimizerModelIsConfigured("claude_cli", "haiku", env)).toBe(false);
    expect(
      optimizerCredentialFingerprintFromEnvironment("claude_cli", env),
    ).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(
      optimizerChatProviderFromEnvironment("claude_cli", "opus", env),
    ).not.toBeNull();
  });

  it("is unavailable without a token", () => {
    const withoutToken = {
      PROMPTLAB_CLAUDE_CLI_MODEL: "sonnet",
    } as NodeJS.ProcessEnv;
    expect(claudeCliProviderFromEnvironment(withoutToken)).toBeNull();
    expect(
      optimizerModelIsConfigured("claude_cli", "sonnet", withoutToken),
    ).toBe(false);
    expect(
      optimizerCredentialFingerprintFromEnvironment("claude_cli", withoutToken),
    ).toBeNull();
  });

  it("is an executable optimizer that requires a matching credential", () => {
    const policy = providerPurposePolicy("claude_cli", "optimizer");
    expect(policy).toMatchObject({ supported: true, role: "optimizer" });
    expect(providerPurposePolicy("claude_cli", "target").supported).toBe(true);
    expect(providerPurposePolicy("claude_cli", "auxiliary").supported).toBe(
      false,
    );
    const connection = {
      provider: "claude_cli",
      role: "optimizer",
      connectionStatus: "verified",
      requestedModel: "sonnet",
      credentialFingerprint: "sha256:" + "a".repeat(64),
    };
    expect(
      providerConnectionMatchesPolicy(
        "claude_cli",
        "sonnet",
        policy,
        connection,
        "sha256:" + "a".repeat(64),
      ),
    ).toBe(true);
    expect(
      providerConnectionMatchesPolicy(
        "claude_cli",
        "sonnet",
        policy,
        connection,
        "sha256:" + "b".repeat(64),
      ),
    ).toBe(false);
  });
});

describe("Claude Code as the main (target) model", () => {
  it("sends the prompt as-is with the chosen effort and a neutral system prompt", async () => {
    const completion = await provider().runTarget({
      model: "sonnet",
      reasoningEffort: "high",
      text: "Jelaskan fotosintesis singkat.",
    });
    const record = await readRecord();
    expect(record.stdin).toBe("Jelaskan fotosintesis singkat.");
    expect(record.args).toEqual(
      expect.arrayContaining(["--model", "sonnet", "--effort", "high"]),
    );
    expect(record.systemPrompt).not.toContain("optimizer");
    expect(record.env.MAX_THINKING_TOKENS).toBeUndefined();
    expect(completion.text).toBe("Prompt yang lebih baik.");
  });

  it("omits --effort and disables thinking when no effort is chosen", async () => {
    await provider().runTarget({
      model: "sonnet",
      reasoningEffort: null,
      text: "Halo",
    });
    const record = await readRecord();
    expect(record.args).not.toContain("--effort");
    expect(record.env.MAX_THINKING_TOKENS).toBe("0");
  });

  it("rejects an unknown effort level before spawning", async () => {
    const error = await rejectionOf(
      provider().runTarget({
        model: "sonnet",
        reasoningEffort: "turbo",
        text: "Halo",
      }),
    );
    expect(error).toBeInstanceOf(ApiModelProviderError);
    expect(existsSync(join(directory, "record.json"))).toBe(false);
  });

  it("builds the model catalog and binds verification to the current login", () => {
    const env = {
      [CLAUDE_CLI_ENVIRONMENT_NAMES.token]: TOKEN,
      [CLAUDE_CLI_ENVIRONMENT_NAMES.models]: "sonnet,opus",
    };
    const models = claudeCliTargetModels(env);
    expect(models.map((model) => model.id)).toEqual(["sonnet", "opus"]);
    expect(models[0]).toMatchObject({
      displayName: "Claude Sonnet",
      defaultReasoningEffort: "medium",
      inputModalities: ["text"],
    });
    expect(models[0]!.supportedReasoningEfforts).toContain("max");

    const fingerprint = optimizerCredentialFingerprintFromEnvironment(
      "claude_cli",
      env,
    )!;
    const snapshot = claudeCliTargetVerificationSnapshot({
      requestedModel: "sonnet",
      responseModel: "claude-sonnet-4-6",
      credentialFingerprint: fingerprint,
      checkedAt: new Date().toISOString(),
      reasoningEffort: "low",
    });
    expect(claudeCliTargetVerificationMatches(snapshot, "sonnet", env)).toBe(
      true,
    );
    expect(claudeCliTargetVerificationMatches(snapshot, "opus", env)).toBe(
      false,
    );
    expect(
      claudeCliTargetVerificationMatches(snapshot, "sonnet", {
        ...env,
        [CLAUDE_CLI_ENVIRONMENT_NAMES.token]: "sk-ant-oat01-another-account",
      }),
    ).toBe(false);
    expect(
      claudeCliTargetVerificationMatches(snapshot, "sonnet", {
        ...env,
        [CLAUDE_CLI_ENVIRONMENT_NAMES.models]: "opus",
      }),
    ).toBe(false);
  });
});
