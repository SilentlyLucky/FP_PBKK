import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ClaudeCliLoginError,
  ClaudeCliLoginSession,
  claudeCliLoginFingerprint,
  claudeCliLoginPresent,
  isOfficialClaudeLoginUrl,
  logoutClaudeCli,
  readClaudeCliAccountStatus,
} from "./claude-cli-login.js";
import {
  ClaudeCliProvider,
  claudeCliCredentialFromEnvironment,
  claudeCliStatusFromEnvironment,
} from "./claude-cli-provider.js";
import { optimizerCredentialFingerprintFromEnvironment } from "./optimizer-provider.js";

const GOOD_CODE = "good-code-0123456789#state-abc";
const AUTHORIZE_URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=s";

/** Mimics `claude auth login|status|logout` and a `-p` call. */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.CLAUDE_CONFIG_DIR;
const creds = path.join(dir, ".credentials.json");
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit: ${AUTHORIZE_URL}\\nPaste code here if prompted > ");
  let input = "";
  process.stdin.on("data", (c) => {
    input += c;
    if (!input.includes("\\n")) return;
    if (input.trim() !== "${GOOD_CODE}") { console.error("Login failed: 400"); process.exit(1); }
    fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", accountUuid: "acct-1", organizationUuid: "org-1", subscriptionType: "max" } }));
    console.log("Login successful.");
    process.exit(0);
  });
} else if (args[0] === "auth" && args[1] === "status") {
  const loggedIn = fs.existsSync(creds);
  console.log(JSON.stringify(loggedIn ? { loggedIn, authMethod: "claude.ai", email: "user@example.com", subscriptionType: "max" } : { loggedIn, authMethod: "none" }));
} else if (args[0] === "auth" && args[1] === "logout") {
  fs.rmSync(creds, { force: true });
} else {
  let stdin = "";
  process.stdin.on("data", (c) => (stdin += c));
  process.stdin.on("end", () => {
    fs.writeFileSync(path.join(path.dirname(process.argv[1]), "record.json"), JSON.stringify({ env: process.env }));
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", usage: {}, modelUsage: {} }));
  });
}
`;

let directory: string;
let authDirectory: string;
let binaryPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "promptlab-claude-login-test-"));
  authDirectory = join(directory, "auth");
  await mkdir(authDirectory);
  binaryPath = join(directory, "claude");
  await writeFile(binaryPath, FAKE_CLI);
  await chmod(binaryPath, 0o755);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function rejectionOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected rejection");
}

describe("Claude Code subscription login", () => {
  it("logs in with the pasted code and is used without any env token", async () => {
    const options = { authDirectory, binaryPath };
    expect(claudeCliLoginPresent(authDirectory)).toBe(false);

    const rejected = await ClaudeCliLoginSession.start(options);
    expect(rejected.authorizeUrl).toBe(AUTHORIZE_URL);
    expect(
      await rejectionOf(rejected.submitCode("wrong-code-0123456789#x")),
    ).toMatchObject({ code: "CODE_REJECTED" });

    const session = await ClaudeCliLoginSession.start(options);
    expect(await rejectionOf(session.submitCode("short"))).toBeInstanceOf(
      ClaudeCliLoginError,
    );
    await session.submitCode(`  ${GOOD_CODE}\n`);

    expect(claudeCliLoginPresent(authDirectory)).toBe(true);
    expect(await readClaudeCliAccountStatus(options)).toEqual({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "user@example.com",
      subscriptionType: "max",
    });

    const env = {
      PROMPTLAB_CLAUDE_CLI_AUTH_DIR: authDirectory,
      PROMPTLAB_CLAUDE_CLI_MODEL: "sonnet",
    } as NodeJS.ProcessEnv;
    expect(claudeCliStatusFromEnvironment(env).keyConfigured).toBe(true);
    expect(claudeCliCredentialFromEnvironment(env)).toEqual({
      kind: "config_directory",
      path: authDirectory,
    });
    const fingerprint = optimizerCredentialFingerprintFromEnvironment(
      "claude_cli",
      env,
    );
    expect(fingerprint).toBe(claudeCliLoginFingerprint(authDirectory));
    expect(fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    // The login wins over an env token, so the fingerprint follows the login.
    expect(
      optimizerCredentialFingerprintFromEnvironment("claude_cli", {
        ...env,
        PROMPTLAB_CLAUDE_CLI_OAUTH_TOKEN: "sk-ant-oat01-other",
      }),
    ).toBe(fingerprint);

    const provider = new ClaudeCliProvider({
      credential: { kind: "config_directory", path: authDirectory },
      binaryPath,
    });
    await provider.complete({
      model: "sonnet",
      purpose: "optimizer",
      messages: [{ role: "user", content: "Balas OK." }],
    });
    const record = JSON.parse(
      await readFile(join(directory, "record.json"), "utf8"),
    ) as { env: Record<string, string> };
    expect(record.env.CLAUDE_CONFIG_DIR).toBe(authDirectory);
    expect(record.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(record.env.HOME).not.toBe(authDirectory);

    await logoutClaudeCli(options);
    expect(claudeCliLoginPresent(authDirectory)).toBe(false);
    expect(existsSync(join(authDirectory, ".credentials.json"))).toBe(false);
    expect(claudeCliStatusFromEnvironment(env).keyConfigured).toBe(false);
  });

  it("accepts only official Claude authorize URLs", () => {
    expect(isOfficialClaudeLoginUrl(AUTHORIZE_URL)).toBe(true);
    expect(
      isOfficialClaudeLoginUrl("https://claude.ai/oauth/authorize?x=1"),
    ).toBe(true);
    expect(
      isOfficialClaudeLoginUrl("https://evil.example/oauth/authorize"),
    ).toBe(false);
    expect(isOfficialClaudeLoginUrl("http://claude.com/oauth/authorize")).toBe(
      false,
    );
  });

  it("reports a missing CLI as unavailable", async () => {
    expect(
      await rejectionOf(
        ClaudeCliLoginSession.start({
          authDirectory,
          binaryPath: join(directory, "missing"),
        }),
      ),
    ).toMatchObject({ code: "CLI_UNAVAILABLE" });
  });
});
