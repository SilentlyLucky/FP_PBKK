import { describe, expect, it } from "vitest";
import { progressStep, traceProgress } from "./workspace-progress";

describe("workspace progress", () => {
  it("distinguishes failures, unavailable sources and empty searches", () => {
    const finish = (resultSummary: unknown) =>
      progressStep("tool.completed", {
        toolName: "search_knowledge",
        resultSummary,
      });
    expect(finish({ executionStatus: "failed" })).toMatchObject({
      state: "failed",
    });
    expect(finish({ status: "failed" })).toMatchObject({ state: "failed" });
    expect(finish({ available: false })).toMatchObject({ state: "warning" });
    expect(finish({ resultCount: 0 })).toMatchObject({
      state: "done",
      label: expect.stringContaining("tidak ada hasil"),
    });
    expect(
      progressStep("agent.action", {
        phase: "knowledge_retrieval",
        strategyUsed: "lexical",
        fallbackReason: "embedding_unavailable",
        evidenceCount: 2,
      }),
    ).toMatchObject({
      state: "warning",
      label: expect.stringContaining("2 kutipan"),
    });
  });
  it("replays the same feedback for skipped retrieval, retries and fallback", () => {
    for (const phase of [
      "planning",
      "graph_fallback",
      "knowledge_retrieval",
      "answering",
      "optimizer_decision",
      "optimizer_rewrite",
    ]) {
      const output = { strategyUsed: "none" };
      expect(
        traceProgress({
          step: 1,
          kind: "other",
          status: "decided",
          input: null,
          name: phase,
          output,
        }),
      ).toEqual(progressStep("agent.action", { ...output, phase }));
    }
    expect(
      progressStep("agent.action", {
        phase: "optimization_decision",
        decision: "retry_invalid_format",
      })?.state,
    ).toBe("warning");
  });
  it("does not interpret arbitrary tool names or summaries as display text", () => {
    const step = progressStep("tool.started", {
      toolName: "secret",
      summary: "private",
    });
    expect(step).toEqual({ label: "Alat lain", state: "start" });
    expect(progressStep("usage.snapshot", {})).toBeNull();
    expect(
      traceProgress({
        name: "get_source",
        step: 1,
        kind: "retrieve",
        status: "failed",
        input: null,
        output: null,
      }),
    ).toMatchObject({ state: "failed", tool: "get_source" });
  });

  it("langkah jejak tidak muncul sebagai kegiatan percakapan", () => {
    expect(
      progressStep("agent.action", { phase: "step", step: {} }),
    ).toBeNull();
  });
});
