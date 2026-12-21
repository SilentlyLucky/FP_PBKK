/**
 * Agen v4 coding, a port of promptlab-pilot lcb_v4.py (solve) and lcb_pilot.py
 * (direct, prompt, extract). Same order, prompts, sampling and caps as the
 * LiveCodeBench run that scored 58.3% against 50.3% for thinking alone.
 *
 *   1 thinking  32768, 0.6 / 0.95 / presence 0,   seed s+100
 *   2 direct     8192, 0.7 / 0.8  / presence 1.5, seed s
 *   3 repair     8192, 0.6 / 0.95 / presence 0,   seed s+300
 * Each candidate runs against the public examples in the sandbox. The first
 * one that passes is the answer, otherwise the last attempt is shown.
 */
import type {
  Sandbox,
  SandboxCheckResult,
  SandboxIoTest,
} from "./sandbox-client.ts";
import type {
  StreamChatRequest,
  StreamChatResult,
  StreamStop,
} from "./vllm-stream.ts";

export const CODE_SEED = 1;
const THINK_CAP = 32_768;
const DIRECT_CAP = 8192;

/** Languages the sandbox can compile or run. Python is the benchmark language. */
export const EXECUTABLE_LANGUAGES = [
  "python",
  "c",
  "cpp",
  "javascript",
  "typescript",
  "sql",
  "bash",
  "java",
] as const;
export type ExecutableLanguage = (typeof EXECUTABLE_LANGUAGES)[number];

interface LanguageProfile {
  /** Name in the prompts. "Python 3" keeps the benchmark wording. */
  name: string;
  fence: string;
  comment: string;
  stdin: string;
  /** Extra format rule, for example the class name Java needs. */
  rule: string;
}

const PROFILES: Record<ExecutableLanguage, LanguageProfile> = {
  python: {
    name: "Python 3",
    fence: "python",
    comment: "#",
    stdin: "Read input from stdin and write output to stdout.",
    rule: "",
  },
  c: {
    name: "C (C17, gcc)",
    fence: "c",
    comment: "//",
    stdin: "Read input from stdin and write output to stdout.",
    rule: "Include a main function. ",
  },
  cpp: {
    name: "C++17 (g++)",
    fence: "cpp",
    comment: "//",
    stdin: "Read input from stdin and write output to stdout.",
    rule: "Include a main function. ",
  },
  javascript: {
    name: "JavaScript (Node.js 22)",
    fence: "javascript",
    comment: "//",
    stdin:
      "Read input from stdin with require('fs').readFileSync(0, 'utf8') and write output with console.log.",
    rule: "",
  },
  typescript: {
    name: "TypeScript (Node.js 22 type stripping)",
    fence: "typescript",
    comment: "//",
    stdin:
      "Read input from stdin with require('fs').readFileSync(0, 'utf8') and write output with console.log.",
    rule: "Do not use enums, namespaces or parameter properties. ",
  },
  sql: {
    name: "SQLite SQL",
    fence: "sql",
    comment: "--",
    stdin:
      "The tables from the example already exist. Write only the query that produces the expected rows.",
    rule: "",
  },
  bash: {
    name: "Bash",
    fence: "bash",
    comment: "#",
    stdin: "Read input from stdin and write output to stdout.",
    rule: "",
  },
  java: {
    name: "Java 17",
    fence: "java",
    comment: "//",
    stdin: "Read input from stdin and write output to stdout.",
    rule: "Use public class Main with a main method. ",
  },
};

export function isExecutableLanguage(
  value: string,
): value is ExecutableLanguage {
  return (EXECUTABLE_LANGUAGES as readonly string[]).includes(value);
}

function solverSystem(language: ExecutableLanguage): string {
  return `You are an expert competitive programmer. Return only a complete correct ${PROFILES[language].name} solution.`;
}

function repairSystem(language: ExecutableLanguage): string {
  return `Debug the algorithm and check constraints, boundary cases and examples. If incomplete, solve from scratch. Return only one complete ${PROFILES[language].name} code block. No explanation.`;
}

const CODE_RE = /```[\w+#.-]*[ \t]*\n?([\s\S]*?)```/giu;

export type CodeTrialMode = "think" | "direct" | "repair";
export type CodeBadge =
  "Lolos contoh" | "Lolos cek dasar" | "Ragu" | "Tidak dieksekusi";

export interface CodeProblem {
  /** The user's request, self contained. */
  question: string;
  /** Defaults to Python, the benchmark language. */
  language?: ExecutableLanguage;
  entryPoint: string | null;
  ioTests: SandboxIoTest[];
  asserts: string[];
  /** One line telling the model which language to explain in. */
  languageNote: string;
  /** The user turned thinking off: start from the direct attempt. */
  skipThinking?: boolean;
}

export interface CodeTrial {
  mode: CodeTrialMode;
  ok: boolean;
  code: string;
  text: string;
  stop: StreamStop;
  outTokens: number;
  seconds: number;
  passed: number;
  total: number;
  feedback: string | null;
}

export interface CodeSolverDeps {
  chat(
    label: CodeTrialMode,
    request: StreamChatRequest,
  ): Promise<StreamChatResult>;
  sandbox: Sandbox;
  emit(phase: string, payload: Record<string, unknown>): Promise<void>;
  signal: AbortSignal;
}

export interface CodeOutcome {
  text: string;
  badge: CodeBadge;
  executed: boolean;
  trials: CodeTrial[];
}

/** The last fenced code block, or the whole text when there is none. */
export function extractCode(text: string): string {
  const matches = [...(text ?? "").matchAll(CODE_RE)];
  const last = matches.at(-1);
  return last ? last[1]!.trim() : (text ?? "").trim();
}

export function codePrompt(problem: CodeProblem): string {
  const profile = PROFILES[problem.language ?? "python"];
  const stdio = problem.ioTests.length > 0 && !problem.entryPoint;
  const format = problem.entryPoint
    ? `### Format: Write a complete ${profile.name} solution that defines \`${problem.entryPoint}\`. ${profile.rule}\n`
    : stdio
      ? `### Format: Write a complete ${profile.name} solution. ${profile.stdin} ${profile.rule}\n`
      : `### Format: Write a complete ${profile.name} solution. ${profile.rule}\n`;
  const starter = problem.entryPoint
    ? `${profile.comment} Define ${problem.entryPoint} here.`
    : stdio
      ? `${profile.comment} Read input from stdin and print the answer.`
      : `${profile.comment} Write the solution here.`;
  return (
    `### Question:\n${problem.question}\n\n` +
    format.replace(/ +\n$/u, "\n") +
    `\`\`\`${profile.fence}\n${starter}\n\`\`\`\n\n` +
    `Return the complete solution in one \`\`\`${profile.fence} code block.\n` +
    `After the code block, add at most 3 short lines explaining the approach. ${problem.languageNote}\n`
  );
}

function publicTestsText(problem: CodeProblem): string {
  return JSON.stringify({
    io: problem.ioTests,
    asserts: problem.asserts,
  }).slice(0, 4000);
}

async function check(
  deps: CodeSolverDeps,
  problem: CodeProblem,
  code: string,
): Promise<SandboxCheckResult> {
  return deps.sandbox.check(
    {
      code,
      ioTests: problem.ioTests,
      asserts: problem.asserts,
      language: problem.language ?? "python",
    },
    deps.signal,
  );
}

export async function solveCodeV4(
  problem: CodeProblem,
  deps: CodeSolverDeps,
): Promise<CodeOutcome> {
  const language = problem.language ?? "python";
  const spec = codePrompt(problem);
  const trials: CodeTrial[] = [];
  const hasTests = problem.ioTests.length + problem.asserts.length > 0;
  const modes: CodeTrialMode[] = problem.skipThinking
    ? ["direct", "repair"]
    : ["think", "direct", "repair"];
  for (const mode of modes) {
    let request: StreamChatRequest;
    if (mode === "repair") {
      const previous =
        trials.find((t) => t.code.trim() && t.stop === "done") ??
        trials.at(-1)!;
      const message =
        `${spec}\nPublic tests:\n${publicTestsText(problem)}` +
        `\nPrevious attempt:\n${previous.code.slice(-8000)}` +
        `\nFailure on public examples:\n${String(previous.feedback).slice(0, 1400)}`;
      request = {
        messages: [
          { role: "system", content: repairSystem(language) },
          { role: "user", content: message },
        ],
        think: false,
        temperature: 0.6,
        topP: 0.95,
        maxTokens: DIRECT_CAP,
        presencePenalty: 0,
        seed: CODE_SEED + 300,
        timeoutMs: 1_800_000,
      };
    } else {
      const thinking = mode === "think";
      request = {
        messages: [
          { role: "system", content: solverSystem(language) },
          { role: "user", content: spec },
        ],
        think: thinking,
        temperature: thinking ? 0.6 : 0.7,
        topP: thinking ? 0.95 : 0.8,
        maxTokens: thinking ? THINK_CAP : DIRECT_CAP,
        presencePenalty: thinking ? 0 : 1.5,
        seed: CODE_SEED + (thinking ? 100 : 0),
        timeoutMs: 1_800_000,
      };
    }
    await deps.emit("code_attempt", { mode, status: "started" });
    const result = await deps.chat(mode, request);
    const code = extractCode(result.content);
    const verdict = await check(deps, problem, code);
    const trial: CodeTrial = {
      mode,
      ok: verdict.ok,
      code,
      text: result.content,
      stop: result.stop,
      outTokens: result.outTokens,
      seconds: result.seconds,
      passed: verdict.passed,
      total: verdict.total,
      feedback: verdict.feedback,
    };
    trials.push(trial);
    await deps.emit("code_attempt", {
      mode,
      status: "completed",
      ok: trial.ok,
      passed: trial.passed,
      total: trial.total,
      cut: trial.stop !== "done",
      outTokens: trial.outTokens,
      seconds: Math.round(trial.seconds),
      // Preview for the activity trace only, never sent back to the model.
      language,
      code: trial.code.slice(0, 600),
      feedback: trial.feedback ? String(trial.feedback).slice(0, 400) : null,
    });
    if (trial.ok) break;
  }
  const last = trials.at(-1)!;
  const badge: CodeBadge = last.ok
    ? hasTests
      ? "Lolos contoh"
      : "Lolos cek dasar"
    : "Ragu";
  const text =
    last.mode === "repair" && !/```/u.test(last.text)
      ? `\`\`\`${PROFILES[language].fence}\n${last.code}\n\`\`\``
      : last.text;
  await deps.emit("code_verdict", {
    badge,
    mode: last.mode,
    passed: last.passed,
    total: last.total,
    trials: trials.length,
  });
  return { text, badge, executed: true, trials };
}

/** Code in another language: one thinking call, nothing is executed. */
export async function answerCodeWithoutExecution(
  question: string,
  languageNote: string,
  deps: Pick<CodeSolverDeps, "chat" | "emit">,
): Promise<CodeOutcome> {
  await deps.emit("code_attempt", { mode: "think", status: "started" });
  const result = await deps.chat("think", {
    messages: [
      {
        role: "system",
        content: `You are an expert programmer. Write complete, correct code in one labeled code block, then at most 3 short lines explaining it. ${languageNote}`,
      },
      { role: "user", content: question },
    ],
    think: true,
    temperature: 0.6,
    topP: 0.95,
    maxTokens: THINK_CAP,
    presencePenalty: 0,
    seed: CODE_SEED + 100,
    timeoutMs: 1_800_000,
  });
  await deps.emit("code_attempt", {
    mode: "think",
    status: "completed",
    ok: null,
    cut: result.stop !== "done",
    outTokens: result.outTokens,
    seconds: Math.round(result.seconds),
  });
  await deps.emit("code_verdict", {
    badge: "Tidak dieksekusi",
    mode: "think",
    trials: 1,
  });
  return {
    text: result.content,
    badge: "Tidak dieksekusi",
    executed: false,
    trials: [],
  };
}
