import { describe, expect, it } from "vitest";

import {
  WORKSPACE_CHAT_TRACE_MAX_STEPS,
  appendTraceStep,
  compactTrace,
  traceKindForTool,
  traceStepForEvent,
  type WorkspaceChatTraceStep,
} from "./workspace-chat-trace.ts";

describe("workspace chat trace", () => {
  it("classifies tools by what they are used for", () => {
    expect(traceKindForTool("search_knowledge")).toBe("retrieve");
    expect(traceKindForTool("get_source")).toBe("retrieve");
    expect(traceKindForTool("call_codex_target")).toBe("target");
    expect(traceKindForTool("estimate_tokens")).toBe("check");
    expect(traceKindForTool("unknown_tool")).toBe("other");
  });

  it("records a started and completed step for a tool with short summaries", () => {
    const started = traceStepForEvent(
      "tool.started",
      {
        toolName: "search_knowledge",
        argumentsSummary: { queryCharacters: 42, limit: 5 },
      },
      1,
    );
    const completed = traceStepForEvent(
      "tool.completed",
      {
        toolName: "search_knowledge",
        resultSummary: { resultCount: 1, truncated: false },
      },
      2,
    );
    expect(started).toMatchObject({
      step: 1,
      kind: "retrieve",
      name: "search_knowledge",
      status: "started",
      input: { queryCharacters: 42, limit: 5 },
    });
    expect(completed).toMatchObject({
      step: 2,
      status: "ok",
      output: { resultCount: 1, truncated: false },
    });
  });

  it("marks a failed tool completion as failed", () => {
    const step = traceStepForEvent(
      "tool.completed",
      {
        toolName: "get_source",
        resultSummary: { executionStatus: "failed" },
      },
      3,
    );
    expect(step?.status).toBe("failed");
  });

  it("records optimizer decisions and format retries", () => {
    const decision = traceStepForEvent(
      "agent.action",
      {
        phase: "optimization_decision",
        decision: "no_change",
        model: "Qwen/Qwen3.5-9B",
        summary: "long text that must not be copied into the trace",
      },
      1,
    );
    const retry = traceStepForEvent(
      "agent.action",
      { phase: "optimization_decision", decision: "retry_invalid_format" },
      2,
    );
    expect(decision).toMatchObject({
      kind: "optimize",
      name: "optimizer_decision",
      status: "decided",
      output: { decision: "no_change", model: "Qwen/Qwen3.5-9B" },
    });
    expect(JSON.stringify(decision)).not.toContain("long text");
    expect(retry).toMatchObject({ kind: "retry", status: "failed" });
  });

  it("keeps a safe record of preparation and fallback without raw input", () => {
    expect(traceKindForTool("search_graph_entities")).toBe("retrieve");
    const step = traceStepForEvent(
      "agent.action",
      {
        phase: "knowledge_retrieval",
        strategyUsed: "hybrid",
        query: "private",
        evidenceCount: 2,
      },
      1,
    );
    expect(step?.output).toEqual({ strategyUsed: "hybrid", evidenceCount: 2 });
    expect(
      traceStepForEvent("agent.action", { phase: "graph_fallback" }, 2)?.name,
    ).toBe("graph_fallback");
    expect(
      traceStepForEvent(
        "tool.completed",
        { toolName: "get_source", resultSummary: { status: "failed" } },
        3,
      )?.status,
    ).toBe("failed");
  });

  it("ignores events that are not part of the step trace", () => {
    expect(
      traceStepForEvent("usage.snapshot", { usage: { inputTokens: 10 } }, 1),
    ).toBeNull();
    expect(
      traceStepForEvent("candidate.proposed", { candidate: {} }, 1),
    ).toBeNull();
  });

  it("truncates long values and caps the number of keys", () => {
    const step = traceStepForEvent(
      "tool.completed",
      {
        toolName: "search_knowledge",
        resultSummary: {
          a: "x".repeat(500),
          b: 1,
          c: 2,
          d: 3,
          e: 4,
          f: 5,
          g: 6,
          h: 7,
        },
      },
      1,
    );
    const output = step?.output ?? {};
    expect(Object.keys(output)).toHaveLength(6);
    expect(String(output.a).length).toBeLessThanOrEqual(80);
  });

  it("keeps steps bounded and reports how many were omitted", () => {
    const steps: WorkspaceChatTraceStep[] = [];
    for (
      let index = 0;
      index < WORKSPACE_CHAT_TRACE_MAX_STEPS + 5;
      index += 1
    ) {
      appendTraceStep(steps, "tool.started", {
        toolName: "estimate_tokens",
        argumentsSummary: { textCharacters: index },
      });
    }
    const compact = compactTrace(steps);
    expect(compact.steps).toHaveLength(WORKSPACE_CHAT_TRACE_MAX_STEPS);
    expect(compact.omittedSteps).toBe(5);
  });
});
