import { describe, expect, it } from "vitest";

import {
  compareToBaseline,
  formatDuration,
  parseComparisonResult,
} from "./comparison-metrics";

describe("formatDuration", () => {
  it("memakai satuan sesuai besar waktu", () => {
    expect(formatDuration(420)).toBe("420 md");
    expect(formatDuration(12_400)).toBe("12,4 dtk");
    expect(formatDuration(185_000)).toBe("3 mnt 05 dtk");
    expect(formatDuration(119_800)).toBe("2 mnt");
  });
});

describe("compareToBaseline", () => {
  it("menandai arah angka tanpa menilai", () => {
    expect(compareToBaseline(46, 20, "lebih lama", "lebih cepat")).toEqual({
      label: "2,3x lebih lama dari baseline",
      tone: "more",
    });
    expect(compareToBaseline(10, 40, "lebih banyak", "lebih sedikit")).toEqual({
      label: "4x lebih sedikit dari baseline",
      tone: "less",
    });
    expect(compareToBaseline(20, 20.5, "a", "b").tone).toBe("same");
    expect(compareToBaseline(null, 20, "a", "b").tone).toBe("none");
    expect(compareToBaseline(5, 0, "a", "b").tone).toBe("none");
  });
});

describe("parseComparisonResult", () => {
  it("membaca metrik dan lencana", () => {
    const result = parseComparisonResult({
      text: "Jawaban",
      workspaceChat: {
        engine: "agent",
        thinking: true,
        taskSpec: { route: "math", difficulty: "hard" },
        solver: { kind: "math", badge: "Terverifikasi" },
        metrics: {
          elapsedMs: 5000,
          modelCalls: 3,
          inputTokens: 100,
          outputTokens: 200,
          calls: [
            { label: "pahami", inputTokens: 50, outputTokens: 10, seconds: 1 },
            { nope: true },
          ],
        },
      },
    });
    expect(result).toMatchObject({
      text: "Jawaban",
      engine: "agent",
      badge: "Terverifikasi",
      kind: "math",
      route: "math",
      thinking: true,
    });
    expect(result?.metrics?.calls).toHaveLength(1);
    expect(result?.metrics?.outputTokens).toBe(200);
  });

  it("membaca jejak dan membuang langkah rusak", () => {
    const result = parseComparisonResult({
      text: "x",
      workspaceChat: {
        activityTrace: {
          steps: [
            {
              n: 1,
              kind: "router",
              title: "Router Pahami",
              output: "route=math",
              decision: { choice: "Jalur math", reason: "soal hitungan" },
              metrics: { seconds: 3.1, inputTokens: 640, outputTokens: 210 },
            },
            { n: 2, kind: "aneh", title: "x" },
            { kind: "llm" },
          ],
        },
      },
    });
    expect(result?.trace).toHaveLength(1);
    expect(result?.trace[0]).toMatchObject({
      n: 1,
      input: null,
      decision: { choice: "Jalur math" },
      metrics: { inputTokens: 640, stop: null, thinking: false },
    });
  });

  it("run lama tanpa metrik tetap terbaca", () => {
    const result = parseComparisonResult({ text: "x", workspaceChat: {} });
    expect(result?.metrics).toBeNull();
    expect(result?.engine).toBe("agent");
    expect(parseComparisonResult({ nope: 1 })).toBeNull();
  });
});
