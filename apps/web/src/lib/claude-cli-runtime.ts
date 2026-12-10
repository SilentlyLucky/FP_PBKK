import { randomUUID } from "node:crypto";

import {
  CLAUDE_CLI_ENVIRONMENT_NAMES,
  ClaudeCliLoginError,
  ClaudeCliLoginSession,
  claudeCliAuthDirectoryFromEnvironment,
  claudeCliLoginPresent,
  claudeCliTokenFromEnvironment,
  logoutClaudeCli,
  readClaudeCliAccountStatus,
  type ClaudeCliAuthOptions,
} from "@promptlab/providers";

/** What the Settings card needs about the Claude Code login; no secrets. */
export interface ClaudeCliAccountView {
  /** The server has a login volume, so the UI login button can work. */
  loginAvailable: boolean;
  /** Which credential the optimizer uses right now. */
  source: "login" | "token" | null;
  email: string | null;
  subscriptionType: string | null;
}

export interface ClaudeCliLoginView {
  loginId: string;
  authorizeUrl: string;
  expiresAt: string;
}

interface LoginFlow {
  loginId: string;
  session: ClaudeCliLoginSession;
  expiresAt: number;
  expiryTimer: NodeJS.Timeout;
}

type ClaudeGlobal = typeof globalThis & {
  __promptLabClaudeLoginFlow?: LoginFlow | null;
  __promptLabClaudeAccountCache?: {
    value: ClaudeCliAccountView;
    at: number;
  } | null;
};

const LOGIN_TTL_MS = 10 * 60_000;
const ACCOUNT_CACHE_MS = 15_000;

function root(): ClaudeGlobal {
  return globalThis as ClaudeGlobal;
}

function authOptions(): ClaudeCliAuthOptions | null {
  const authDirectory = claudeCliAuthDirectoryFromEnvironment();
  if (!authDirectory) return null;
  const binaryPath =
    process.env[CLAUDE_CLI_ENVIRONMENT_NAMES.binary]?.trim() || undefined;
  return binaryPath ? { authDirectory, binaryPath } : { authDirectory };
}

function clearFlow(): void {
  const flow = root().__promptLabClaudeLoginFlow;
  if (!flow) return;
  clearTimeout(flow.expiryTimer);
  flow.session.cancel();
  root().__promptLabClaudeLoginFlow = null;
}

function invalidateAccountCache(): void {
  root().__promptLabClaudeAccountCache = null;
}

export async function claudeCliAccount(): Promise<ClaudeCliAccountView> {
  const cached = root().__promptLabClaudeAccountCache;
  if (cached && Date.now() - cached.at < ACCOUNT_CACHE_MS) return cached.value;
  const options = authOptions();
  const tokenConfigured = Boolean(claudeCliTokenFromEnvironment());
  let value: ClaudeCliAccountView = {
    loginAvailable: options !== null,
    source: tokenConfigured ? "token" : null,
    email: null,
    subscriptionType: null,
  };
  if (options && claudeCliLoginPresent(options.authDirectory)) {
    try {
      const status = await readClaudeCliAccountStatus(options);
      if (status.loggedIn) {
        value = {
          loginAvailable: true,
          source: "login",
          email: status.email,
          subscriptionType: status.subscriptionType,
        };
      }
    } catch {
      // A missing CLI keeps the token-or-nothing view computed above.
    }
  }
  root().__promptLabClaudeAccountCache = { value, at: Date.now() };
  return value;
}

export async function startClaudeCliLogin(): Promise<ClaudeCliLoginView> {
  const options = authOptions();
  if (!options) throw new ClaudeCliLoginError("CLI_UNAVAILABLE");
  // A new attempt replaces an older one; its URL and code stop working.
  clearFlow();
  const session = await ClaudeCliLoginSession.start(options);
  const loginId = randomUUID();
  const flow: LoginFlow = {
    loginId,
    session,
    expiresAt: Date.now() + LOGIN_TTL_MS,
    expiryTimer: setTimeout(() => {
      if (root().__promptLabClaudeLoginFlow?.loginId === loginId) clearFlow();
    }, LOGIN_TTL_MS),
  };
  flow.expiryTimer.unref();
  root().__promptLabClaudeLoginFlow = flow;
  return {
    loginId,
    authorizeUrl: session.authorizeUrl,
    expiresAt: new Date(flow.expiresAt).toISOString(),
  };
}

export async function submitClaudeCliLoginCode(
  loginId: unknown,
  code: unknown,
): Promise<ClaudeCliAccountView> {
  const flow = root().__promptLabClaudeLoginFlow;
  if (
    typeof loginId !== "string" ||
    !flow ||
    flow.loginId !== loginId ||
    !flow.session.running
  ) {
    throw new ClaudeCliLoginError("LOGIN_CLOSED");
  }
  if (typeof code !== "string") throw new ClaudeCliLoginError("INVALID_CODE");
  try {
    await flow.session.submitCode(code);
  } catch (error) {
    // An invalid format can be corrected; any exchange failure ends the flow.
    if (
      !(error instanceof ClaudeCliLoginError) ||
      error.code !== "INVALID_CODE"
    ) {
      clearFlow();
    }
    throw error;
  }
  clearFlow();
  invalidateAccountCache();
  return claudeCliAccount();
}

export async function logoutClaudeCliAccount(): Promise<ClaudeCliAccountView> {
  const options = authOptions();
  clearFlow();
  if (options) await logoutClaudeCli(options);
  invalidateAccountCache();
  return claudeCliAccount();
}

export function claudeCliLoginFailureMessage(error: unknown): string {
  if (!(error instanceof ClaudeCliLoginError)) {
    return "Login Claude Code tidak dapat diproses.";
  }
  switch (error.code) {
    case "CLI_UNAVAILABLE":
      return "Claude Code CLI atau folder login belum tersedia di server.";
    case "LOGIN_URL_MISSING":
      return "Claude Code tidak memberikan alamat login resmi. Coba lagi.";
    case "INVALID_CODE":
      return "Kode tidak dikenali. Salin seluruh kode dari halaman Claude, lalu tempel lagi.";
    case "CODE_REJECTED":
      return "Kode ditolak atau sudah kedaluwarsa. Mulai login lagi.";
    case "LOGIN_TIMEOUT":
      return "Penukaran kode melewati batas waktu. Mulai login lagi.";
    case "LOGIN_CLOSED":
      return "Sesi login sudah berakhir. Mulai login lagi.";
  }
}
