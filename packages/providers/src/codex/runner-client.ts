import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { CODEX_CLI_VERSION } from "./app-server-contract.ts";
import { CODEX_ISOLATION_POLICY_VERSION } from "./isolation.ts";
import { CODEX_EGRESS_POLICY_VERSION } from "./network-egress.ts";
import {
  CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES,
  CodexRunnerFrameDecoder,
  encodeCodexRunnerFrame,
  parseCodexRunnerServerFrame,
  type CodexRunnerErrorCode,
  type CodexRunnerReadyFrame,
} from "./runner-protocol.ts";

const RUNNER_HANDSHAKE_TIMEOUT_MS = 15_000;

export class CodexRunnerConnectionError extends Error {
  constructor(
    readonly code: CodexRunnerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CodexRunnerConnectionError";
  }
}

export interface CodexRunnerConnection {
  child: ChildProcess;
  cliVersion: string;
  codexHomeFingerprint: string;
}

/** Open the fixed host app-server session and return its bounded stdio proxy. */
export async function connectCodexHostRunner(
  socketPath: string,
  options: {
    expectedVersion?: string;
    connect?: typeof createConnection;
    handshakeTimeoutMs?: number;
  } = {},
): Promise<CodexRunnerConnection> {
  if (!socketPath.startsWith("/") || socketPath.length > 200) {
    throw new CodexRunnerConnectionError(
      "codex_isolation_unavailable",
      "The host Codex runner socket path is invalid.",
    );
  }

  const socket = (options.connect ?? createConnection)(socketPath);
  const process = new CodexRunnerChild(socket);
  const ready = await process.waitForReady(
    options.handshakeTimeoutMs ?? RUNNER_HANDSHAKE_TIMEOUT_MS,
  );
  const expectedVersion = options.expectedVersion ?? CODEX_CLI_VERSION;
  if (
    ready.cliVersion !== expectedVersion ||
    ready.isolationPolicyVersion !== CODEX_ISOLATION_POLICY_VERSION ||
    ready.egressPolicyVersion !== CODEX_EGRESS_POLICY_VERSION
  ) {
    process.kill();
    throw new CodexRunnerConnectionError(
      "codex_isolation_unavailable",
      "The host Codex runner policy does not match this PromptLab adapter.",
    );
  }
  return {
    child: process as unknown as ChildProcess,
    cliVersion: ready.cliVersion,
    codexHomeFingerprint: ready.codexHomeFingerprint,
  };
}

class CodexRunnerChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private socketConnected = false;
  private readyFrame: CodexRunnerReadyFrame | null = null;
  private readyResolve: ((frame: CodexRunnerReadyFrame) => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyPromise: Promise<CodexRunnerReadyFrame> | null = null;
  private closed = false;
  private forceCloseTimer: NodeJS.Timeout | null = null;

  constructor(private readonly socket: Socket) {
    super();
    // An early socket failure can arrive before CodexAppServerSession attaches.
    this.on("error", () => undefined);
    const decoder = new CodexRunnerFrameDecoder(
      (frame) => this.receiveFrame(frame),
      () => this.protocolFailure(),
    );
    socket.on("data", (data: Buffer) => decoder.push(data));
    socket.once("connect", () => {
      this.socketConnected = true;
      this.emit("spawn");
    });
    socket.once("error", () => this.socketFailure());
    socket.once("close", () => this.socketClosed());
    this.stdin.on("data", (chunk: Buffer | string) => {
      if (this.closed || !this.socketConnected) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (
        let offset = 0;
        offset < data.length && !this.socket.destroyed;
        offset += CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES
      ) {
        const piece = data.subarray(
          offset,
          Math.min(offset + CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES, data.length),
        );
        if (!this.write({ type: "stdin", data: piece.toString("base64") })) {
          this.stdin.pause();
          socket.once("drain", () => this.stdin.resume());
        }
      }
    });
    this.stdin.once("end", () => {
      if (this.closed) return;
      this.write({ type: "close" });
    });
  }

  waitForReady(timeoutMs: number): Promise<CodexRunnerReadyFrame> {
    if (this.readyFrame) return Promise.resolve(this.readyFrame);
    this.readyPromise ??= new Promise<CodexRunnerReadyFrame>(
      (resolveReady, rejectReady) => {
        this.readyResolve = resolveReady;
        this.readyReject = rejectReady;
      },
    );
    const timer = setTimeout(() => {
      this.readyReject?.(
        new CodexRunnerConnectionError(
          "codex_isolation_unavailable",
          "The host Codex runner did not complete its isolation preflight.",
        ),
      );
      this.kill();
    }, timeoutMs);
    timer.unref();
    return this.readyPromise.finally(() => clearTimeout(timer));
  }

  kill(): boolean {
    if (this.closed) return false;
    this.write({ type: "cancel" });
    this.closed = true;
    this.forceCloseTimer = setTimeout(() => this.socket.destroy(), 2_500);
    this.forceCloseTimer.unref();
    return true;
  }

  private receiveFrame(value: unknown): void {
    let frame;
    try {
      frame = parseCodexRunnerServerFrame(value);
    } catch {
      this.protocolFailure();
      return;
    }
    if (frame.type === "ready") {
      if (this.readyFrame || this.closed) {
        this.protocolFailure();
        return;
      }
      this.readyFrame = frame;
      this.readyResolve?.(frame);
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    if (!this.readyFrame) {
      if (frame.type === "error") {
        this.rejectHandshake(
          new CodexRunnerConnectionError(frame.code, frame.message),
        );
        return;
      }
      this.protocolFailure();
      return;
    }
    if (frame.type === "stdout") {
      const data = Buffer.from(frame.data, "base64");
      if (!this.stdout.write(data)) {
        this.socket.pause();
        this.stdout.once("drain", () => this.socket.resume());
      }
      return;
    }
    if (frame.type === "exit") {
      this.clearForceCloseTimer();
      this.exitCode = frame.code;
      this.signalCode = isSignal(frame.signal) ? frame.signal : null;
      this.closed = true;
      this.stdin.destroy();
      this.stdout.end();
      this.emit("exit", this.exitCode, this.signalCode);
      return;
    }
    this.protocolFailure();
  }

  private rejectHandshake(error: Error): void {
    if (!this.readyFrame) this.readyReject?.(error);
    this.readyReject = null;
    this.readyResolve = null;
    this.closed = true;
    this.clearForceCloseTimer();
    this.socket.end();
  }

  private protocolFailure(): void {
    this.rejectHandshake(
      new CodexRunnerConnectionError(
        "runner_protocol_error",
        "The host Codex runner returned an invalid session frame.",
      ),
    );
  }

  private socketFailure(): void {
    this.clearForceCloseTimer();
    const error = new CodexRunnerConnectionError(
      "codex_isolation_unavailable",
      "The host Codex runner connection failed.",
    );
    if (!this.readyFrame) this.rejectHandshake(error);
    else this.emit("error", error);
  }

  private socketClosed(): void {
    this.clearForceCloseTimer();
    if (!this.readyFrame) {
      this.rejectHandshake(
        new CodexRunnerConnectionError(
          "codex_isolation_unavailable",
          "The host Codex runner closed before isolation preflight completed.",
        ),
      );
    }
    if (this.exitCode === null && this.signalCode === null) {
      this.exitCode = 1;
      this.stdout.end();
      this.stdin.destroy();
      this.emit("exit", this.exitCode, null);
    }
    this.closed = true;
  }

  private clearForceCloseTimer(): void {
    if (!this.forceCloseTimer) return;
    clearTimeout(this.forceCloseTimer);
    this.forceCloseTimer = null;
  }

  private write(frame: Parameters<typeof encodeCodexRunnerFrame>[0]): boolean {
    if (this.socket.destroyed || !this.socket.writable) return false;
    try {
      return this.socket.write(encodeCodexRunnerFrame(frame));
    } catch {
      return false;
    }
  }
}

function isSignal(value: string | null): value is NodeJS.Signals {
  return (
    typeof value === "string" &&
    [
      "SIGABRT",
      "SIGALRM",
      "SIGBUS",
      "SIGCHLD",
      "SIGCONT",
      "SIGFPE",
      "SIGHUP",
      "SIGILL",
      "SIGINT",
      "SIGIO",
      "SIGIOT",
      "SIGKILL",
      "SIGPIPE",
      "SIGPOLL",
      "SIGPROF",
      "SIGPWR",
      "SIGQUIT",
      "SIGSEGV",
      "SIGSTKFLT",
      "SIGSTOP",
      "SIGSYS",
      "SIGTERM",
      "SIGTRAP",
      "SIGTSTP",
      "SIGTTIN",
      "SIGTTOU",
      "SIGURG",
      "SIGUSR1",
      "SIGUSR2",
      "SIGVTALRM",
      "SIGWINCH",
      "SIGXCPU",
      "SIGXFSZ",
    ].includes(value)
  );
}
