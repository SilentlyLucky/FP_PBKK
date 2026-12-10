import {
  chmod,
  chown,
  lstat,
  realpath,
  unlink,
} from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import {
  spawn,
  type ChildProcess,
} from "node:child_process";
import type { Readable } from "node:stream";

import { CODEX_APP_SERVER_ARGS, CODEX_CLI_VERSION } from "./app-server-contract.ts";
import {
  CODEX_ISOLATION_POLICY_VERSION,
  CodexIsolationError,
  createCodexIsolationRuntime,
  preflightCodexBwrap,
  spawnCodexAppServer,
  type CodexIsolationRuntime,
} from "./isolation.ts";
import { CODEX_EGRESS_POLICY_VERSION } from "./network-egress.ts";
import {
  CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES,
  CodexRunnerFrameDecoder,
  CodexRunnerProtocolError,
  encodeCodexRunnerFrame,
  parseCodexRunnerClientFrame,
  type CodexRunnerErrorCode,
} from "./runner-protocol.ts";

export const CODEX_HOST_RUNNER_SOCKET_PATH =
  "/run/promptlab-codex/runner.sock" as const;
export const CODEX_HOST_RUNNER_MAX_SESSIONS = 4 as const;
const CHILD_EXIT_GRACE_MS = 1_000;
const PREPARE_TIMEOUT_MS = 15_000;
const activeSocketsByServer = new WeakMap<Server, Set<Socket>>();
const activeSessionsByServer = new WeakMap<Server, Set<Promise<void>>>();

export interface CodexHostRunnerOptions {
  maxConcurrentSessions?: number;
  expectedVersion?: string;
  createRuntime?: () => Promise<CodexIsolationRuntime>;
  preflight?: (runtime: CodexIsolationRuntime) => string;
  spawnAppServer?: (
    runtime: CodexIsolationRuntime,
    args: readonly string[],
  ) => ChildProcess;
}

/**
 * Accepts one fixed app-server session per Unix connection. The peer cannot
 * choose a command, CLI arguments, environment, or runtime mounts.
 */
export function createCodexHostRunnerServer(
  options: CodexHostRunnerOptions = {},
): Server {
  const activeSockets = new Set<Socket>();
  const activeSessions = new Set<Promise<void>>();
  const maxSessions = options.maxConcurrentSessions ?? CODEX_HOST_RUNNER_MAX_SESSIONS;
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 16) {
    throw new RangeError("Codex runner session limit must be between 1 and 16.");
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.setNoDelay(true);
    if (activeSockets.size >= maxSessions) {
      writeFrame(socket, {
        type: "error",
        code: "runner_busy",
        message: "The host Codex runner has reached its session limit.",
      });
      socket.end();
      return;
    }

    activeSockets.add(socket);
    socket.once("close", () => {
      activeSockets.delete(socket);
    });
    const session = serveCodexSession(socket, options);
    activeSessions.add(session);
    void session.then(
      () => activeSessions.delete(session),
      () => activeSessions.delete(session),
    );
  });
  activeSocketsByServer.set(server, activeSockets);
  activeSessionsByServer.set(server, activeSessions);
  return server;
}

/** Stop accepting sessions, cancel active children, and remove the socket. */
export async function shutdownCodexHostRunner(
  server: Server,
  socketPath = process.env.PROMPTLAB_CODEX_RUNNER_SOCKET_PATH ??
    CODEX_HOST_RUNNER_SOCKET_PATH,
): Promise<void> {
  const activeSockets = activeSocketsByServer.get(server) ?? new Set<Socket>();
  const activeSessions = activeSessionsByServer.get(server) ?? new Set<Promise<void>>();
  const closed = new Promise<void>((resolveClose, rejectClose) => {
    try {
      server.close((error) =>
        error ? rejectClose(error) : resolveClose(),
      );
    } catch (error) {
      rejectClose(error);
    }
  });
  for (const socket of activeSockets) socket.end();
  await closed;
  await Promise.allSettled([...activeSessions]);
  try {
    const existing = await lstat(socketPath);
    const currentUid =
      typeof process.getuid === "function" ? process.getuid() : -1;
    if (existing.isSocket() && currentUid >= 0 && existing.uid === currentUid) {
      await unlink(socketPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function serveCodexSession(
  socket: Socket,
  options: CodexHostRunnerOptions,
): Promise<void> {
  let runtime: CodexIsolationRuntime | null = null;
  let child: ChildProcess | null = null;
  let ready = false;
  let finishing: Promise<void> | null = null;
  let closeTimer: NodeJS.Timeout | null = null;
  let inputClosed = false;
  let setupPending = true;
  let clientGoneDuringSetup = false;

  const finalize = (terminate: boolean): Promise<void> => {
    finishing ??= (async () => {
      if (closeTimer) clearTimeout(closeTimer);
      if (terminate && child) await terminateChild(child);
      await runtime?.close().catch(() => undefined);
      runtime = null;
    })();
    return finishing;
  };

  const fail = async (
    code: CodexRunnerErrorCode,
    message: string,
  ): Promise<void> => {
    if (!socket.destroyed) {
      writeFrame(socket, { type: "error", code, message });
      socket.end();
    }
    await finalize(true);
  };

  const decoder = new CodexRunnerFrameDecoder(
    (rawFrame) => {
      let frame;
      try {
        frame = parseCodexRunnerClientFrame(rawFrame);
      } catch {
        void fail(
          "runner_protocol_error",
          "The host Codex runner received an invalid session frame.",
        );
        return;
      }
      if (!ready || !child) {
        void fail(
          "runner_protocol_error",
          "The host Codex runner received data before session preflight completed.",
        );
        return;
      }
      if (frame.type === "stdin") {
        if (inputClosed || !child.stdin || child.stdin.destroyed) return;
        const data = Buffer.from(frame.data, "base64");
        if (!child.stdin.write(data)) {
          socket.pause();
          child.stdin.once("drain", () => socket.resume());
        }
        return;
      }
      if (frame.type === "close") {
        if (!inputClosed) {
          inputClosed = true;
          child.stdin?.end();
          closeTimer = setTimeout(() => {
            void finalize(true);
          }, CHILD_EXIT_GRACE_MS);
          closeTimer.unref();
        }
        return;
      }
      void finalize(true);
    },
    () => {
      void fail(
        "runner_protocol_error",
        "The host Codex runner received an invalid session frame.",
      );
    },
  );

  socket.on("data", (data: Buffer) => decoder.push(data));
  socket.once("close", () => {
    if (setupPending) clientGoneDuringSetup = true;
    else void finalize(true);
  });
  socket.once("end", () => {
    if (setupPending) clientGoneDuringSetup = true;
    if (!inputClosed) void finalize(true);
  });
  socket.once("error", () => void finalize(true));

  try {
    runtime = await (options.createRuntime ?? createHostIsolationRuntime)();
    if (clientGoneDuringSetup || socket.destroyed) {
      await runtime.close().catch(() => undefined);
      runtime = null;
      setupPending = false;
      return;
    }
    setupPending = false;
    const cliVersion = (options.preflight ?? preflightCodexBwrap)(runtime);
    const expectedVersion = options.expectedVersion ?? CODEX_CLI_VERSION;
    if (cliVersion !== expectedVersion) {
      await fail(
        "codex_cli_version_unsupported",
        `Codex CLI ${expectedVersion} is required by the verified app-server adapter.`,
      );
      return;
    }
    if (socket.destroyed) {
      await finalize(true);
      return;
    }

    child = (options.spawnAppServer ?? spawnFixedAppServer)(
      runtime,
      CODEX_APP_SERVER_ARGS,
    );
    if (socket.destroyed) {
      await finalize(true);
      return;
    }
    try {
      await waitForSpawn(child);
    } catch {
      await fail(
        "app_server_unavailable",
        "Codex app-server could not be started by the host runner.",
      );
      return;
    }
    if (socket.destroyed) {
      await finalize(true);
      return;
    }

    let resolveChildExit!: () => void;
    const childExit = new Promise<void>((resolveExit) => {
      resolveChildExit = resolveExit;
    });
    child.once("error", () => {
      void fail(
        "app_server_unavailable",
        "Codex app-server stopped unexpectedly.",
      );
      resolveChildExit();
    });
    child.once("exit", (code, signal) => {
      if (!socket.destroyed) {
        writeFrame(socket, {
          type: "exit",
          code: Number.isInteger(code) ? code : null,
          signal: typeof signal === "string" ? signal : null,
        });
        socket.end();
      }
      void finalize(false);
      resolveChildExit();
    });

    ready = true;
    await writeFrame(socket, {
      type: "ready",
      cliVersion,
      codexHomeFingerprint: runtime.authHomeFingerprint,
      isolationPolicyVersion: CODEX_ISOLATION_POLICY_VERSION,
      egressPolicyVersion: CODEX_EGRESS_POLICY_VERSION,
    });
    attachChildOutput(child.stdout, socket);
    await childExit;
    await finalize(false);
  } catch (error) {
    if (error instanceof CodexIsolationError) {
      await fail(error.code, error.message);
    } else {
      await fail(
        "codex_isolation_unavailable",
        "The host Codex isolation preflight could not be completed.",
      );
    }
  }
}

async function createHostIsolationRuntime(): Promise<CodexIsolationRuntime> {
  if (!process.env.PROMPTLAB_CODEX_AUTH_HOME_HOST) {
    throw new CodexIsolationError(
      "codex_isolation_unavailable",
      "The host runner requires PROMPTLAB_CODEX_AUTH_HOME_HOST to point to the shared dedicated Codex home.",
    );
  }
  return createCodexIsolationRuntime(process.env);
}

function spawnFixedAppServer(
  runtime: CodexIsolationRuntime,
  args: readonly string[],
): ChildProcess {
  if (args !== CODEX_APP_SERVER_ARGS) {
    throw new CodexIsolationError(
      "codex_isolation_unavailable",
      "The host runner rejected a non-fixed Codex app-server command.",
    );
  }
  return spawnCodexAppServer(runtime, CODEX_APP_SERVER_ARGS, {
    stdio: ["pipe", "pipe", "ignore"],
  });
}

function attachChildOutput(
  stdout: Readable | null,
  socket: Socket,
): void {
  if (!stdout) {
    socket.destroy(new Error("Codex app-server stdout was unavailable."));
    return;
  }
  stdout.on("data", (chunk: Buffer | string) => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (
      let offset = 0;
      offset < data.length && !socket.destroyed;
      offset += CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES
    ) {
      const piece = data.subarray(
        offset,
        Math.min(offset + CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES, data.length),
      );
      if (!writeFrame(socket, { type: "stdout", data: piece.toString("base64") })) {
        stdout.pause();
        socket.once("drain", () => stdout.resume());
      }
    }
  });
}

function writeFrame(
  socket: Socket,
  frame: Parameters<typeof encodeCodexRunnerFrame>[0],
): boolean {
  if (socket.destroyed || !socket.writable) return false;
  try {
    return socket.write(encodeCodexRunnerFrame(frame));
  } catch {
    return false;
  }
}

async function waitForSpawn(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const timer = setTimeout(() => {
      cleanup();
      rejectSpawn(new Error("Codex process spawn timed out."));
    }, PREPARE_TIMEOUT_MS);
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
    };
    const onSpawn = () => {
      cleanup();
      resolveSpawn();
    };
    const onError = (error: Error) => {
      cleanup();
      rejectSpawn(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  if (await waitForExit(child, CHILD_EXIT_GRACE_MS)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
  await waitForExit(child, CHILD_EXIT_GRACE_MS);
}

async function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolveExit) => {
    let settled = false;
    const done = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolveExit(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref();
    child.once("exit", onExit);
  });
}

/** Validate and start the systemd-owned Unix socket listener. */
export async function listenCodexHostRunner(
  socketPath = process.env.PROMPTLAB_CODEX_RUNNER_SOCKET_PATH ??
    CODEX_HOST_RUNNER_SOCKET_PATH,
): Promise<Server> {
  if (!socketPath.startsWith("/")) {
    throw new Error("Codex runner socket path must be absolute.");
  }
  const normalizedSocketPath = resolve(socketPath);
  if (normalizedSocketPath !== socketPath) {
    throw new Error("Codex runner socket path must be normalized.");
  }
  const directory = dirname(socketPath);
  const directoryInfo = await lstat(directory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error("Codex runner socket directory must be a real directory.");
  }
  if ((directoryInfo.mode & 0o002) !== 0 || (await realpath(directory)) !== directory) {
    throw new Error("Codex runner socket directory permissions are unsafe.");
  }
  const runnerUid = typeof process.getuid === "function" ? process.getuid() : -1;
  try {
    const existing = await lstat(socketPath);
    if (!existing.isSocket() || existing.uid !== runnerUid) {
      throw new Error("Refusing to replace a non-owned Codex runner path.");
    }
    throw new Error("Codex runner socket path already exists; refusing to replace it.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const server = createCodexHostRunnerServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  await chmod(socketPath, 0o660);
  if (typeof process.getuid === "function" && typeof process.getgid === "function") {
    await chown(socketPath, process.getuid(), process.getgid());
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    void listenCodexHostRunner()
      .then(async (server) => {
        const stop = () => {
          const forceExit = setTimeout(() => process.exit(1), 8_000);
          forceExit.unref();
          void shutdownCodexHostRunner(server).finally(() => {
            clearTimeout(forceExit);
            process.exit(0);
          });
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      })
    .catch(() => {
      process.exitCode = 1;
    });
}
