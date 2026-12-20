/**
 * Wires the benchmark solvers (math and coding) to the vLLM stream client and
 * the sandbox container. main.ts supplies usage recording and run events.
 */
import {
  createSandboxClient,
  plainSameAnswer,
  SandboxUnavailableError,
  type Sandbox,
} from "./sandbox-client.ts";
import {
  createVllmStreamChat,
  type StreamChat,
  type StreamChatRequest,
  type StreamChatResult,
} from "./vllm-stream.ts";
import { isCut, solveMathV4 } from "./workspace-v4-math.ts";
import {
  answerCodeWithoutExecution,
  solveCodeV4,
} from "./workspace-v4-code.ts";
import type { V4SolverAnswer, V4Solvers } from "./workspace-v4.ts";

export function v4StreamChatFromEnvironment(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): StreamChat | null {
  const baseUrl = env.PROMPTLAB_VLLM_BASE_URL?.trim();
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.replace(/\/+$/u, "").endsWith("/v1")
    )
      return null;
  } catch {
    return null;
  }
  const fallback = Number(env.PROMPTLAB_VLLM_CONTEXT_WINDOW_TOKENS?.trim());
  return createVllmStreamChat({
    baseUrl,
    apiKey: env.PROMPTLAB_VLLM_API_KEY?.trim() ?? "",
    model,
    fallbackContextTokens:
      Number.isSafeInteger(fallback) && fallback > 0 ? fallback : 8192,
  });
}

export function sandboxFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Sandbox | null {
  const url = env.PROMPTLAB_SANDBOX_URL?.trim();
  return url ? createSandboxClient(url) : null;
}

/** Stand-in when no sandbox is configured: nothing runs, answers compare as text. */
const NO_SANDBOX: Sandbox = {
  available: async () => false,
  languages: async () => [],
  runPython: async () => {
    throw new SandboxUnavailableError();
  },
  check: async () => {
    throw new SandboxUnavailableError();
  },
  sameAnswer: async (a, b) => plainSameAnswer(a, b),
};

export interface V4RuntimeDeps {
  streamChat: StreamChat;
  sandbox: Sandbox | null;
  signal: AbortSignal;
  emit(phase: string, payload: Record<string, unknown>): Promise<void>;
  /** Called after every model call, for usage records and events. */
  onCall(
    label: string,
    request: StreamChatRequest,
    result: StreamChatResult,
  ): Promise<void>;
}

export function createV4Solvers(deps: V4RuntimeDeps): V4Solvers {
  const sandbox = deps.sandbox ?? NO_SANDBOX;
  let calls = 0;
  const chat = async (label: string, request: StreamChatRequest) => {
    const result = await deps.streamChat(request, deps.signal);
    calls += 1;
    await deps.onCall(label, request, result);
    return result;
  };
  const sandboxReady = async () => {
    const ready = await sandbox.available(deps.signal);
    if (!ready)
      await deps.emit("sandbox_unavailable", {
        summary: "Sandbox Python tidak tersedia. Kode tidak dijalankan.",
      });
    return ready;
  };
  const countFrom = (before: number) => calls - before;

  return {
    async math(problem, mode) {
      const before = calls;
      const outcome = await solveMathV4(problem, mode, {
        chat,
        sandbox,
        sandboxReady: await sandboxReady(),
        emit: deps.emit,
        signal: deps.signal,
      });
      return {
        text: outcome.text,
        badge: outcome.badge,
        source: outcome.source,
        executed: outcome.attempts.some((a) => a.executed),
        modelCalls: countFrom(before),
        attempts: outcome.attempts.map((a) => ({
          name: a.name,
          answer: a.answer?.slice(0, 200) ?? null,
          cut: isCut(a),
          execs: a.execs,
          executed: a.executed,
          calls: a.calls,
          outTokens: a.outTokens,
          seconds: Math.round(a.seconds),
        })),
      } satisfies V4SolverAnswer;
    },
    async code(task) {
      const before = calls;
      const supported = await sandbox.languages(deps.signal);
      if (!supported.includes(task.language)) {
        await deps.emit("sandbox_unavailable", {
          summary: supported.length
            ? "Sandbox belum mendukung bahasa ini. Kode tidak dijalankan."
            : "Sandbox tidak tersedia. Kode tidak dijalankan.",
        });
        return codeWithoutExecution(task.question, task.languageNote, before);
      }
      const outcome = await solveCodeV4(task, {
        chat,
        sandbox,
        emit: deps.emit,
        signal: deps.signal,
      });
      return {
        text: outcome.text,
        badge: outcome.badge,
        source: outcome.trials.at(-1)?.mode ?? null,
        executed: true,
        modelCalls: countFrom(before),
        attempts: outcome.trials.map((t) => ({
          mode: t.mode,
          ok: t.ok,
          passed: t.passed,
          total: t.total,
          cut: t.stop !== "done",
          outTokens: t.outTokens,
          seconds: Math.round(t.seconds),
        })),
      } satisfies V4SolverAnswer;
    },
    codeWithoutExecution(question, languageNote) {
      return codeWithoutExecution(question, languageNote, calls);
    },
  };

  async function codeWithoutExecution(
    question: string,
    languageNote: string,
    before: number,
  ): Promise<V4SolverAnswer> {
    const outcome = await answerCodeWithoutExecution(question, languageNote, {
      chat,
      emit: deps.emit,
    });
    return {
      text: outcome.text,
      badge: outcome.badge,
      source: "think",
      executed: false,
      modelCalls: countFrom(before),
      attempts: [],
    };
  }
}
