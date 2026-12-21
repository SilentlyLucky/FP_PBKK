/**
 * Agen v4 matematika, a port of promptlab-pilot math_pilot.py (single, native,
 * finalize) and math_v4.py (decide_h with the rescue fallback). Prompts,
 * sampling, token caps and seeds match the benchmark that scored 85.7% on
 * AIME 2025, AIME 2026 and HMMT February 2026.
 *
 *   A  direct, no thinking, 8192, 0.7 / 0.8 / presence 1.5, seed s
 *   B  TIR with run_python tool calls, 4096 per turn, 4 runs, 0.8 / 0.95 / 1.5, seed s+1
 *   C  same as B with seed s+2, only when A and B disagree
 *   two valid attempts agree            -> Terverifikasi
 *   else thinking 60000, 1.0 / 0.95 / 1.5, seed s+3
 *     finished                          -> Selesai penuh
 *     cut, answer rescued from the tail -> Ragu
 */
import type { Sandbox } from "./sandbox-client.ts";
import type {
  StreamChatRequest,
  StreamChatResult,
  StreamMessage,
  StreamStop,
} from "./vllm-stream.ts";

export const MATH_SEED = 1000;
export const THINK_CAP = 60_000;
const DIRECT_CAP = 8192;
const TIR_CAP = 4096;
const TIR_MAX_EXEC = 4;

const SUFFIX =
  "\nPlease reason step by step, and put your final answer within \\boxed{}.";
const NATIVE_SYSTEM = [
  "You solve math problems with a Python tool. Do not do long calculations or case",
  "analysis by hand: call the run_python tool (sympy, numpy) to compute, solve,",
  "enumerate, or check it, and print the result.",
  "Call the tool early, after at most a few lines of setup.",
  "Keep prose brief. Put the final answer within \\boxed{}.",
].join("\n");
const COT_SYSTEM = [
  "You solve math problems by careful step by step reasoning, without code.",
  "Keep it concise. Put the final answer within \\boxed{}.",
].join("\n");
const TOOLS = [
  {
    type: "function",
    function: {
      name: "run_python",
      description:
        "Execute Python 3 code (sympy, numpy available) and return stdout.",
      parameters: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
  },
] as const;

export type MathAttemptName = "A" | "B" | "C" | "think";
export type MathBadge = "Terverifikasi" | "Selesai penuh" | "Ragu";

export interface MathAttempt {
  name: MathAttemptName;
  answer: string | null;
  /** The text the user sees when this attempt is chosen. */
  text: string;
  stops: StreamStop[];
  outTokens: number;
  calls: number;
  seconds: number;
  execs: number;
  /** B and C ran as plain reasoning because the sandbox was down. */
  executed: boolean;
}

export interface MathSolverDeps {
  chat(
    label: MathAttemptName | "rescue",
    request: StreamChatRequest,
  ): Promise<StreamChatResult>;
  sandbox: Sandbox;
  sandboxReady: boolean;
  emit(phase: string, payload: Record<string, unknown>): Promise<void>;
  signal: AbortSignal;
}

export interface MathOutcome {
  answer: string | null;
  text: string;
  badge: MathBadge;
  source: "suara valid" | "think" | "think terpotong" | "mayoritas" | "A";
  attempts: MathAttempt[];
}

/** Content of the last \boxed{...}, brace balanced. */
export function lastBoxed(text: string | null | undefined): string | null {
  if (!text) return null;
  const at = text.lastIndexOf("\\boxed");
  if (at === -1) return null;
  const open = text.indexOf("{", at);
  if (open === -1) return null;
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return null;
}

export function isCut(attempt: Pick<MathAttempt, "stops">): boolean {
  return attempt.stops.some(
    (stop) => stop === "length" || stop === "repeat" || stop === "timeout",
  );
}

class Tally {
  outTokens = 0;
  calls = 0;
  seconds = 0;
  stops: StreamStop[] = [];
  add(result: StreamChatResult) {
    this.outTokens += result.outTokens;
    this.calls += 1;
    this.seconds += result.seconds;
    this.stops.push(result.stop);
  }
}

/** Fresh short conversation with the problem and the tail of the attempt. */
async function finalize(
  deps: MathSolverDeps,
  messages: StreamMessage[],
  tally: Tally,
  seed: number,
): Promise<string> {
  const problem = messages.find((m) => m.role === "user")?.content ?? "";
  const attempt = messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .join("\n")
    .slice(-2500);
  const result = await deps.chat("rescue", {
    messages: [
      {
        role: "user",
        content:
          `Problem:\n${problem}\n\nUnfinished solution attempt (tail):\n${attempt}\n\n` +
          "Based on this, reply with one line only: \\boxed{best final answer}. No explanation.",
      },
    ],
    think: false,
    temperature: 0.3,
    topP: 0.8,
    maxTokens: 200,
    seed,
  });
  tally.add(result);
  return result.content;
}

async function single(
  deps: MathSolverDeps,
  name: MathAttemptName,
  problem: string,
  options: {
    think: boolean;
    cap: number;
    temperature: number;
    topP: number;
    seed: number;
    system?: string;
  },
): Promise<MathAttempt> {
  const tally = new Tally();
  const messages: StreamMessage[] = [
    ...(options.system
      ? [{ role: "system" as const, content: options.system }]
      : []),
    { role: "user", content: problem + SUFFIX },
  ];
  const result = await deps.chat(name, {
    messages,
    think: options.think,
    temperature: options.temperature,
    topP: options.topP,
    maxTokens: options.cap,
    presencePenalty: 1.5,
    seed: options.seed,
    timeoutMs: 2_400_000,
  });
  tally.add(result);
  let text = result.content;
  let answer = lastBoxed(text);
  if (
    answer === null &&
    (result.stop === "length" ||
      result.stop === "repeat" ||
      result.stop === "timeout")
  ) {
    messages.push({
      role: "assistant",
      content: `${result.thinking}\n${text}`.slice(-3000),
    });
    const rescued = await finalize(deps, messages, tally, options.seed);
    answer = lastBoxed(rescued);
    if (answer !== null) text = `${text}\n\n$$\\boxed{${answer}}$$`.trim();
  }
  return {
    name,
    answer,
    text,
    stops: tally.stops,
    outTokens: tally.outTokens,
    calls: tally.calls,
    seconds: tally.seconds,
    execs: 0,
    executed: false,
  };
}

function toolCode(argumentsText: string): string {
  try {
    const parsed = JSON.parse(argumentsText) as unknown;
    if (parsed && typeof parsed === "object" && "code" in parsed) {
      const code = (parsed as { code: unknown }).code;
      return typeof code === "string" ? code : "";
    }
    return "";
  } catch {
    return argumentsText;
  }
}

async function native(
  deps: MathSolverDeps,
  name: "B" | "C",
  problem: string,
  seed: number,
): Promise<MathAttempt> {
  const tally = new Tally();
  const messages: StreamMessage[] = [
    { role: "system", content: NATIVE_SYSTEM },
    { role: "user", content: problem },
  ];
  let execs = 0;
  let answer: string | null = null;
  let text = "";
  for (let turn = 0; turn < TIR_MAX_EXEC + 1; turn += 1) {
    const result = await deps.chat(name, {
      messages,
      think: false,
      temperature: 0.8,
      topP: 0.95,
      maxTokens: TIR_CAP,
      seed,
      presencePenalty: 1.5,
      ...(execs < TIR_MAX_EXEC ? { tools: TOOLS } : {}),
    });
    tally.add(result);
    text = result.content;
    if (result.toolCalls.length) {
      messages.push({
        role: "assistant",
        content: text,
        tool_calls: result.toolCalls,
      });
      for (const call of result.toolCalls) {
        const run = await deps.sandbox.runPython(
          toolCode(call.function.arguments),
          deps.signal,
        );
        execs += 1;
        await deps.emit("math_tool", {
          attempt: name,
          ok: run.ok,
          execs,
          // Preview for the activity trace only, never sent back to the model.
          code: toolCode(call.function.arguments).slice(0, 800),
          output: String(run.output ?? "").slice(0, 400),
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id ?? "call0",
          content: run.output,
        });
      }
      continue;
    }
    answer = lastBoxed(text);
    if (answer === null) {
      messages.push({ role: "assistant", content: text.slice(-3000) });
      const rescued = await finalize(deps, messages, tally, seed);
      answer = lastBoxed(rescued);
      if (answer !== null) text = `${text}\n\n$$\\boxed{${answer}}$$`.trim();
    }
    break;
  }
  return {
    name,
    answer,
    text,
    stops: tally.stops,
    outTokens: tally.outTokens,
    calls: tally.calls,
    seconds: tally.seconds,
    execs,
    executed: true,
  };
}

/** B and C without a sandbox: the CoT attempt from the design (section 7a). */
async function attemptB(
  deps: MathSolverDeps,
  name: "B" | "C",
  problem: string,
  seed: number,
): Promise<MathAttempt> {
  if (deps.sandboxReady) return native(deps, name, problem, seed);
  return single(deps, name, problem, {
    think: false,
    cap: DIRECT_CAP,
    temperature: 0.7,
    topP: 0.95,
    seed,
    system: COT_SYSTEM,
  });
}

async function tracked(
  deps: MathSolverDeps,
  name: MathAttemptName,
  run: () => Promise<MathAttempt>,
): Promise<MathAttempt> {
  await deps.emit("math_attempt", { attempt: name, status: "started" });
  const attempt = await run();
  await deps.emit("math_attempt", {
    attempt: name,
    status: "completed",
    answer: attempt.answer?.slice(0, 200) ?? null,
    cut: isCut(attempt),
    execs: attempt.execs,
    executed: attempt.executed,
    outTokens: attempt.outTokens,
    seconds: Math.round(attempt.seconds),
  });
  return attempt;
}

/** First valid attempt that at least one other valid attempt agrees with. */
async function validVote(
  deps: MathSolverDeps,
  attempts: MathAttempt[],
): Promise<MathAttempt | null> {
  const valid = attempts.filter((a) => !isCut(a) && a.answer !== null);
  for (const candidate of valid) {
    let votes = 0;
    for (const other of valid) {
      if (
        other === candidate ||
        (await deps.sandbox.sameAnswer(
          candidate.answer,
          other.answer,
          deps.signal,
        ))
      )
        votes += 1;
    }
    if (votes >= 2) return candidate;
  }
  return null;
}

function withAnswer(attempt: MathAttempt): string {
  if (attempt.answer === null) return attempt.text;
  if (attempt.text.includes("\\boxed")) return attempt.text;
  return `${attempt.text}\n\n$$\\boxed{${attempt.answer}}$$`.trim();
}

export async function solveMathV4(
  problem: string,
  mode: "auto" | "none" | "thinking",
  deps: MathSolverDeps,
): Promise<MathOutcome> {
  const attempts: MathAttempt[] = [];
  const think = () =>
    tracked(deps, "think", () =>
      single(deps, "think", problem, {
        think: true,
        cap: THINK_CAP,
        temperature: 1,
        topP: 0.95,
        seed: MATH_SEED + 3,
      }),
    );
  const finish = async (outcome: MathOutcome): Promise<MathOutcome> => {
    await deps.emit("math_verdict", {
      badge: outcome.badge,
      source: outcome.source,
      answer: outcome.answer?.slice(0, 200) ?? null,
      attempts: outcome.attempts.length,
      votes: outcome.attempts.map((item) => ({
        name: item.name,
        answer: item.answer?.slice(0, 60) ?? null,
        cut: isCut(item),
      })),
    });
    return outcome;
  };

  if (mode === "thinking") {
    const t = await think();
    attempts.push(t);
    return finish({
      answer: t.answer,
      text: withAnswer(t),
      badge: isCut(t) ? "Ragu" : "Selesai penuh",
      source: isCut(t) ? "think terpotong" : "think",
      attempts,
    });
  }

  const [a, b] = await Promise.all([
    tracked(deps, "A", () =>
      single(deps, "A", problem, {
        think: false,
        cap: DIRECT_CAP,
        temperature: 0.7,
        topP: 0.8,
        seed: MATH_SEED,
      }),
    ),
    tracked(deps, "B", () => attemptB(deps, "B", problem, MATH_SEED + 1)),
  ]);
  attempts.push(a, b);
  if (!(await deps.sandbox.sameAnswer(a.answer, b.answer, deps.signal))) {
    attempts.push(
      await tracked(deps, "C", () =>
        attemptB(deps, "C", problem, MATH_SEED + 2),
      ),
    );
  }
  const winner = await validVote(deps, attempts);
  if (winner) {
    // Show the prose of A when A is part of the agreement.
    const shown =
      winner.name !== "A" &&
      !isCut(a) &&
      (await deps.sandbox.sameAnswer(a.answer, winner.answer, deps.signal))
        ? a
        : winner;
    return finish({
      answer: winner.answer,
      text: withAnswer(shown),
      badge: "Terverifikasi",
      source: "suara valid",
      attempts,
    });
  }
  if (mode === "none") {
    const fallback = attempts.find((x) => x.answer !== null) ?? a;
    return finish({
      answer: fallback.answer,
      text: withAnswer(fallback),
      badge: "Ragu",
      source: "A",
      attempts,
    });
  }
  const t = await think();
  attempts.push(t);
  return finish({
    answer: t.answer,
    text: withAnswer(t),
    badge: isCut(t) ? "Ragu" : "Selesai penuh",
    source: isCut(t) ? "think terpotong" : "think",
    attempts,
  });
}
