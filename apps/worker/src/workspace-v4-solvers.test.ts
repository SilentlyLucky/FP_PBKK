import { describe, expect, it } from "vitest";

import { plainSameAnswer, type Sandbox } from "./sandbox-client.ts";
import {
  applyStreamChunk,
  isRepetitive,
  type StreamChatRequest,
  type StreamChatResult,
  type StreamStop,
  type StreamToolCall,
} from "./vllm-stream.ts";
import { lastBoxed, MATH_SEED, solveMathV4 } from "./workspace-v4-math.ts";
import { codePrompt, extractCode, solveCodeV4 } from "./workspace-v4-code.ts";

function reply(
  content: string,
  stop: StreamStop = "done",
  toolCalls: StreamToolCall[] = [],
): StreamChatResult {
  return {
    content,
    thinking: "",
    toolCalls,
    outTokens: 100,
    promptTokens: 50,
    stop,
    seconds: 1,
    maxTokens: 8192,
  };
}

function fakeSandbox(overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    available: async () => true,
    languages: async () => ["python", "c", "javascript", "sql"],
    runPython: async () => ({ ok: true, output: "42\n" }),
    check: async () => ({ ok: true, passed: 1, total: 1, feedback: null }),
    sameAnswer: async (a, b) => plainSameAnswer(a, b),
    ...overrides,
  };
}

function mathHarness(
  answers: Partial<Record<string, StreamChatResult[]>>,
  sandbox = fakeSandbox(),
) {
  const requests: Array<{ label: string; request: StreamChatRequest }> = [];
  const events: Array<[string, Record<string, unknown>]> = [];
  const queues = new Map(
    Object.entries(answers).map(([k, v]) => [k, [...(v ?? [])]]),
  );
  return {
    requests,
    events,
    deps: {
      chat: async (label: string, request: StreamChatRequest) => {
        requests.push({ label, request });
        const next = queues.get(label)?.shift();
        if (!next) throw new Error(`no reply for ${label}`);
        return next;
      },
      sandbox,
      sandboxReady: true,
      emit: async (phase: string, payload: Record<string, unknown>) => {
        events.push([phase, payload]);
      },
      signal: new AbortController().signal,
    },
  };
}

describe("stream helpers", () => {
  it("collects content, reasoning, tool calls and the finish reason", () => {
    const state = {
      content: "",
      thinking: "",
      chunks: 0,
      outTokens: 0,
      promptTokens: null as number | null,
      stop: null as StreamStop | null,
      tools: new Map<number, StreamToolCall>(),
    };
    applyStreamChunk(state, { choices: [{ delta: { reasoning: "hmm " } }] });
    applyStreamChunk(state, {
      choices: [
        {
          delta: {
            content: "x",
            tool_calls: [
              {
                index: 0,
                id: "c1",
                function: { name: "run_", arguments: '{"co' },
              },
            ],
          },
        },
      ],
    });
    applyStreamChunk(state, {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: "python", arguments: 'de":"1"}' } },
            ],
          },
          finish_reason: "length",
        },
      ],
    });
    applyStreamChunk(state, {
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 30 },
    });
    expect(state.thinking).toBe("hmm ");
    expect(state.content).toBe("x");
    expect(state.tools.get(0)).toEqual({
      id: "c1",
      type: "function",
      function: { name: "run_python", arguments: '{"code":"1"}' },
    });
    expect(state.stop).toBe("length");
    expect(state.outTokens).toBe(30);
    expect(state.promptTokens).toBe(12);
  });

  it("detects a looping tail like the pilot guard", () => {
    expect(isRepetitive("short")).toBe(false);
    expect(isRepetitive("abc def ghi ".repeat(100))).toBe(true);
    const varied = Array.from(
      { length: 200 },
      (_, i) => `step ${i * 7919}`,
    ).join(" ");
    expect(isRepetitive(varied)).toBe(false);
  });

  it("reads the last boxed answer with nested braces", () => {
    expect(lastBoxed("a \\boxed{1} then \\boxed{\\frac{1}{2}}")).toBe(
      "\\frac{1}{2}",
    );
    expect(lastBoxed("no answer")).toBeNull();
  });
});

describe("solveMathV4", () => {
  it("answers on the fast path when A and B agree, with benchmark sampling", async () => {
    const h = mathHarness({
      A: [reply("Langkah... \\boxed{4}")],
      B: [reply("Jadi \\boxed{4}")],
    });
    const outcome = await solveMathV4("Soal", "auto", h.deps);
    expect(outcome.badge).toBe("Terverifikasi");
    expect(outcome.answer).toBe("4");
    expect(outcome.text).toContain("Langkah");
    const a = h.requests.find((r) => r.label === "A")!.request;
    expect(a).toMatchObject({
      think: false,
      maxTokens: 8192,
      temperature: 0.7,
      topP: 0.8,
      presencePenalty: 1.5,
      seed: MATH_SEED,
    });
    expect(a.messages.at(-1)!.content).toMatch(
      /final answer within \\boxed\{\}\.$/u,
    );
    const b = h.requests.find((r) => r.label === "B")!.request;
    expect(b).toMatchObject({
      think: false,
      maxTokens: 4096,
      temperature: 0.8,
      topP: 0.95,
      presencePenalty: 1.5,
      seed: MATH_SEED + 1,
    });
    expect(b.tools).toHaveLength(1);
    expect(h.requests.some((r) => r.label === "think")).toBe(false);
  });

  it("runs B through the sandbox tool before it answers", async () => {
    const ran: string[] = [];
    const h = mathHarness(
      {
        A: [reply("\\boxed{42}")],
        B: [
          reply("", "done", [
            {
              id: "t1",
              type: "function",
              function: {
                name: "run_python",
                arguments: '{"code":"print(6*7)"}',
              },
            },
          ]),
          reply("Hasil kode 42, \\boxed{42}"),
        ],
      },
      fakeSandbox({
        runPython: async (code) => {
          ran.push(code);
          return { ok: true, output: "42\n" };
        },
      }),
    );
    const outcome = await solveMathV4("Soal", "auto", h.deps);
    expect(ran).toEqual(["print(6*7)"]);
    expect(outcome.badge).toBe("Terverifikasi");
    const second = h.requests.filter((r) => r.label === "B")[1]!.request;
    expect(second.messages.at(-1)).toEqual({
      role: "tool",
      tool_call_id: "t1",
      content: "42\n",
    });
  });

  it("adds C when A and B disagree and accepts a valid pair", async () => {
    const h = mathHarness({
      A: [reply("\\boxed{3}")],
      B: [reply("\\boxed{5}")],
      C: [reply("\\boxed{5}")],
    });
    const outcome = await solveMathV4("Soal", "auto", h.deps);
    expect(outcome.answer).toBe("5");
    expect(outcome.badge).toBe("Terverifikasi");
    expect(h.requests.find((r) => r.label === "C")!.request.seed).toBe(
      MATH_SEED + 2,
    );
  });

  it("escalates to thinking with a 60000 cap when no valid pair agrees", async () => {
    const h = mathHarness({
      A: [reply("\\boxed{1}")],
      B: [reply("\\boxed{2}")],
      C: [reply("\\boxed{3}")],
      think: [reply("Jadi \\boxed{2}")],
    });
    const outcome = await solveMathV4("Soal", "auto", h.deps);
    expect(outcome.badge).toBe("Selesai penuh");
    expect(outcome.answer).toBe("2");
    expect(h.requests.find((r) => r.label === "think")!.request).toMatchObject({
      think: true,
      maxTokens: 60_000,
      temperature: 1,
      topP: 0.95,
      presencePenalty: 1.5,
      seed: MATH_SEED + 3,
    });
  });

  it("does not let cut attempts vote and rescues a cut thinking answer as Ragu", async () => {
    const h = mathHarness({
      A: [reply("\\boxed{7}", "length")],
      B: [reply("\\boxed{7}")],
      C: [reply("\\boxed{9}")],
      think: [reply("panjang sekali", "length")],
      rescue: [reply("\\boxed{7}")],
    });
    const outcome = await solveMathV4("Soal", "auto", h.deps);
    expect(outcome.badge).toBe("Ragu");
    expect(outcome.answer).toBe("7");
    const rescue = h.requests.find((r) => r.label === "rescue")!.request;
    expect(rescue).toMatchObject({
      think: false,
      temperature: 0.3,
      topP: 0.8,
      maxTokens: 200,
    });
    expect(rescue.messages[0]!.content).toContain(
      "Unfinished solution attempt (tail)",
    );
  });

  it("uses plain reasoning for B and C when the sandbox is down", async () => {
    const h = mathHarness({
      A: [reply("\\boxed{4}")],
      B: [reply("\\boxed{4}")],
    });
    const outcome = await solveMathV4("Soal", "auto", {
      ...h.deps,
      sandboxReady: false,
    });
    expect(outcome.badge).toBe("Terverifikasi");
    const b = h.requests.find((r) => r.label === "B")!.request;
    expect(b.tools).toBeUndefined();
    expect(b.messages[0]!.content).toContain("without code");
    expect(outcome.attempts.every((a) => !a.executed)).toBe(true);
  });
});

describe("solveCodeV4", () => {
  const problem = {
    question: "Tulis fungsi add(a, b).",
    entryPoint: "add",
    ioTests: [],
    asserts: ["assert add(1, 2) == 3"],
    languageNote: "Tulis penjelasan dalam bahasa Indonesia.",
  };

  function codeHarness(
    replies: Record<string, StreamChatResult>,
    results: boolean[],
  ) {
    const requests: Array<{ label: string; request: StreamChatRequest }> = [];
    const checked: string[] = [];
    return {
      requests,
      checked,
      deps: {
        chat: async (
          label: "think" | "direct" | "repair",
          request: StreamChatRequest,
        ) => {
          requests.push({ label, request });
          return replies[label]!;
        },
        sandbox: fakeSandbox({
          check: async ({ code }) => {
            checked.push(code);
            const ok = results.shift() ?? false;
            return {
              ok,
              passed: ok ? 1 : 0,
              total: 1,
              feedback: ok ? null : "AssertionError",
            };
          },
        }),
        emit: async () => undefined,
        signal: new AbortController().signal,
      },
    };
  }

  it("stops at the thinking attempt when it passes the examples", async () => {
    const h = codeHarness(
      {
        think: reply(
          "```python\ndef add(a, b):\n    return a + b\n```\nPenjelasan.",
        ),
      },
      [true],
    );
    const outcome = await solveCodeV4(problem, h.deps);
    expect(outcome.badge).toBe("Lolos contoh");
    expect(h.requests.map((r) => r.label)).toEqual(["think"]);
    expect(h.requests[0]!.request).toMatchObject({
      think: true,
      maxTokens: 32_768,
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0,
    });
    expect(h.checked[0]).toBe("def add(a, b):\n    return a + b");
  });

  it("falls back to direct then one repair with the failure, benchmark order", async () => {
    const h = codeHarness(
      {
        think: reply("", "length"),
        direct: reply("```python\ndef add(a, b):\n    return a - b\n```"),
        repair: reply("```python\ndef add(a, b):\n    return a + b\n```"),
      },
      [false, false, true],
    );
    const outcome = await solveCodeV4(problem, h.deps);
    expect(h.requests.map((r) => r.label)).toEqual([
      "think",
      "direct",
      "repair",
    ]);
    expect(h.requests[1]!.request).toMatchObject({
      think: false,
      maxTokens: 8192,
      temperature: 0.7,
      topP: 0.8,
      presencePenalty: 1.5,
    });
    const repair = h.requests[2]!.request;
    expect(repair).toMatchObject({
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0,
      maxTokens: 8192,
    });
    expect(repair.messages[1]!.content).toContain(
      "Previous attempt:\ndef add(a, b):\n    return a - b",
    );
    expect(repair.messages[1]!.content).toContain(
      "Failure on public examples:\nAssertionError",
    );
    expect(outcome.badge).toBe("Lolos contoh");
  });

  it("builds the benchmark prompt and extracts the last code block", () => {
    expect(
      codePrompt({
        ...problem,
        entryPoint: null,
        asserts: [],
        ioTests: [{ input: "1 2", output: "3" }],
      }),
    ).toContain("Read input from stdin and write output to stdout.");
    expect(extractCode("```python\na=1\n```\n```py\nb=2\n```")).toBe("b=2");
  });
});

describe("coding in other languages", () => {
  it("keeps the benchmark wording for Python and names other languages", () => {
    const base = {
      question: "Jumlahkan bilangan genap.",
      entryPoint: null,
      ioTests: [{ input: "3\n1 2 4", output: "6" }],
      asserts: [],
      languageNote: "",
    };
    expect(codePrompt(base)).toContain(
      "### Format: Write a complete Python 3 solution. Read input from stdin and write output to stdout.\n```python\n# Read input",
    );
    const c = codePrompt({ ...base, language: "c" });
    expect(c).toContain("Write a complete C (C17, gcc) solution.");
    expect(c).toContain("```c\n// Read input");
    expect(codePrompt({ ...base, language: "java" })).toContain(
      "Use public class Main with a main method.",
    );
    expect(extractCode("```cpp\nint main(){}\n```")).toBe("int main(){}");
  });

  it("sends the language to the sandbox check", async () => {
    const seen: Array<string | undefined> = [];
    const outcome = await solveCodeV4(
      {
        question: "Tulis query.",
        language: "sql",
        entryPoint: null,
        ioTests: [
          { input: "CREATE TABLE t(x);INSERT INTO t VALUES(1);", output: "1" },
        ],
        asserts: [],
        languageNote: "",
      },
      {
        chat: async () => reply("```sql\nSELECT x FROM t;\n```"),
        sandbox: fakeSandbox({
          check: async (input) => {
            seen.push(input.language);
            return { ok: true, passed: 1, total: 1, feedback: null };
          },
        }),
        emit: async () => undefined,
        signal: new AbortController().signal,
      },
    );
    expect(seen).toEqual(["sql"]);
    expect(outcome.badge).toBe("Lolos contoh");
  });
});
