import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Subscription login for the Claude Code CLI, driven from the PromptLab UI.
 *
 * `claude auth login --claudeai` prints the official authorize URL and then
 * waits for the code the Claude callback page shows. The login is stored in a
 * dedicated CLAUDE_CONFIG_DIR (a Docker volume shared by web and worker), so no
 * token has to be written into an env file.
 */

export const CLAUDE_CLI_AUTH_DIR_ENV = "PROMPTLAB_CLAUDE_CLI_AUTH_DIR";
const CREDENTIALS_FILE = ".credentials.json";
const STATUS_TIMEOUT_MS = 15_000;
const URL_TIMEOUT_MS = 20_000;
const CODE_EXCHANGE_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const OFFICIAL_LOGIN_HOSTS = new Set(["claude.com", "claude.ai"]);
const LOGIN_CODE = /^[A-Za-z0-9._~#-]{16,2048}$/u;

export interface ClaudeCliAuthOptions {
  readonly authDirectory: string;
  readonly binaryPath?: string;
}

export interface ClaudeCliAccountStatus {
  readonly loggedIn: boolean;
  readonly authMethod: string | null;
  readonly email: string | null;
  readonly subscriptionType: string | null;
}

export type ClaudeCliLoginErrorCode =
  | "CLI_UNAVAILABLE"
  | "LOGIN_URL_MISSING"
  | "INVALID_CODE"
  | "CODE_REJECTED"
  | "LOGIN_TIMEOUT"
  | "LOGIN_CLOSED";

export class ClaudeCliLoginError extends Error {
  readonly code: ClaudeCliLoginErrorCode;
  constructor(code: ClaudeCliLoginErrorCode) {
    super(code);
    this.name = "ClaudeCliLoginError";
    this.code = code;
  }
}

export function claudeCliAuthDirectoryFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return env[CLAUDE_CLI_AUTH_DIR_ENV]?.trim() || null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Account identity of the stored subscription login, without any secret. */
function storedLoginIdentity(
  authDirectory: string,
): { accountUuid: string; organizationUuid: string } | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(authDirectory, CREDENTIALS_FILE), "utf8"),
    );
    const oauth = isRecord(parsed) ? parsed.claudeAiOauth : null;
    if (
      !isRecord(oauth) ||
      typeof oauth.refreshToken !== "string" ||
      !oauth.refreshToken ||
      typeof oauth.accountUuid !== "string" ||
      !oauth.accountUuid
    ) {
      return null;
    }
    return {
      accountUuid: oauth.accountUuid,
      organizationUuid:
        typeof oauth.organizationUuid === "string"
          ? oauth.organizationUuid
          : "",
    };
  } catch {
    return null;
  }
}

/** True when the auth directory holds a subscription login the CLI can use. */
export function claudeCliLoginPresent(authDirectory: string | null): boolean {
  return Boolean(authDirectory && storedLoginIdentity(authDirectory));
}

/** Binds verification to the logged-in account, like an API key fingerprint. */
export function claudeCliLoginFingerprint(
  authDirectory: string | null,
): string | null {
  const identity = authDirectory ? storedLoginIdentity(authDirectory) : null;
  if (!identity) return null;
  const digest = createHash("sha256")
    .update(
      `promptlab-claude-cli-login\0${identity.accountUuid}\0${identity.organizationUuid}`,
    )
    .digest("hex");
  return `sha256:${digest}`;
}

function cliEnvironment(authDirectory: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: authDirectory,
    CLAUDE_CONFIG_DIR: authDirectory,
    // No browser exists in the container; the URL is shown in the UI instead.
    BROWSER: "true",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  };
  for (const name of [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env as unknown as NodeJS.ProcessEnv;
}

function runCli(
  options: ClaudeCliAuthOptions,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.binaryPath ?? "claude", [...args], {
      cwd: options.authDirectory,
      env: cliEnvironment(options.authDirectory),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      reject(new ClaudeCliLoginError("CLI_UNAVAILABLE"));
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ stdout, exitCode });
    });
  });
}

export async function readClaudeCliAccountStatus(
  options: ClaudeCliAuthOptions,
): Promise<ClaudeCliAccountStatus> {
  const result = await runCli(
    options,
    ["auth", "status", "--json"],
    STATUS_TIMEOUT_MS,
  );
  try {
    const parsed: unknown = JSON.parse(result.stdout.trim());
    if (!isRecord(parsed)) throw new Error("invalid");
    const text = (value: unknown) =>
      typeof value === "string" && value.length <= 200 ? value : null;
    return {
      loggedIn: parsed.loggedIn === true,
      authMethod: text(parsed.authMethod),
      email: text(parsed.email),
      subscriptionType: text(parsed.subscriptionType),
    };
  } catch {
    return {
      loggedIn: false,
      authMethod: null,
      email: null,
      subscriptionType: null,
    };
  }
}

export async function logoutClaudeCli(
  options: ClaudeCliAuthOptions,
): Promise<void> {
  await runCli(options, ["auth", "logout"], STATUS_TIMEOUT_MS);
}

export function isOfficialClaudeLoginUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      OFFICIAL_LOGIN_HOSTS.has(url.hostname) &&
      url.pathname.includes("/oauth/authorize")
    );
  } catch {
    return false;
  }
}

/** One running `claude auth login` waiting for the pasted callback code. */
export class ClaudeCliLoginSession {
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    readonly authorizeUrl: string,
    private readonly exited: Promise<number | null>,
  ) {}

  static start(options: ClaudeCliAuthOptions): Promise<ClaudeCliLoginSession> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        options.binaryPath ?? "claude",
        ["auth", "login", "--claudeai"],
        {
          cwd: options.authDirectory,
          env: cliEnvironment(options.authDirectory),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let output = "";
      let settled = false;
      const exited = new Promise<number | null>((done) =>
        child.on("close", (exitCode) => done(exitCode)),
      );
      const fail = (code: ClaudeCliLoginErrorCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new ClaudeCliLoginError(code));
      };
      const timer = setTimeout(() => fail("LOGIN_URL_MISSING"), URL_TIMEOUT_MS);
      child.on("error", () => fail("CLI_UNAVAILABLE"));
      child.stderr.on("data", () => {});
      child.stdin.on("error", () => {});
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled || output.length > MAX_OUTPUT_BYTES) return;
        output += chunk.toString("utf8");
        const url = output.match(/https:\/\/\S+/u)?.[0];
        if (!url) return;
        if (!isOfficialClaudeLoginUrl(url)) return fail("LOGIN_URL_MISSING");
        settled = true;
        clearTimeout(timer);
        resolve(new ClaudeCliLoginSession(child, url, exited));
      });
      void exited.then(() => fail("LOGIN_URL_MISSING"));
    });
  }

  /** Sends the code from the Claude callback page and waits for the CLI. */
  async submitCode(rawCode: string): Promise<void> {
    const code = rawCode.trim();
    if (!LOGIN_CODE.test(code)) throw new ClaudeCliLoginError("INVALID_CODE");
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new ClaudeCliLoginError("LOGIN_CLOSED");
    }
    this.child.stdin.write(`${code}\n`);
    const timeout = new Promise<"timeout">((done) =>
      setTimeout(() => done("timeout"), CODE_EXCHANGE_TIMEOUT_MS).unref(),
    );
    const result = await Promise.race([this.exited, timeout]);
    if (result === "timeout") {
      this.cancel();
      throw new ClaudeCliLoginError("LOGIN_TIMEOUT");
    }
    if (result !== 0) throw new ClaudeCliLoginError("CODE_REJECTED");
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  cancel(): void {
    if (this.running) this.child.kill("SIGKILL");
  }
}
