import { describe, expect, it } from "vitest";

import { summarizeRunTokenUsage } from "./run-token-usage";

const metric = (value: number | null) =>
  value === null
    ? { status: "unknown", value: null, reason: "not reported" }
    : { status: "reported", value, observedAt: "2026-12-08T00:00:00.000Z" };

const snapshot = (
  payload: Record<string, unknown>,
  usage: Record<string, number | null>,
) => ({
  eventType: "usage.snapshot",
  payload: {
    ...payload,
    usage: Object.fromEntries(
      Object.entries(usage).map(([key, value]) => [key, metric(value)]),
    ),
  },
});

describe("summarizeRunTokenUsage", () => {
  it("groups prompt optimization calls into optimizer and target steps", () => {
    const result = summarizeRunTokenUsage([
      snapshot(
        { purpose: "optimizer", elapsedMs: 1200, modelCall: 1 },
        { inputTokens: 900, outputTokens: 300, cacheReadTokens: 400 },
      ),
      snapshot(
        { purpose: "optimizer", elapsedMs: 800, modelCall: 2 },
        { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 600 },
      ),
      snapshot(
        { purpose: "target", subject: "baseline", elapsedMs: 500 },
        { inputTokens: 100, outputTokens: 50, cacheReadTokens: null },
      ),
      snapshot(
        { purpose: "target", subject: "candidate", elapsedMs: 600 },
        { inputTokens: 120, outputTokens: null, cacheReadTokens: null },
      ),
      { eventType: "run.completed", payload: { text: "ignored" } },
      {
        eventType: "usage.snapshot",
        payload: {
          purpose: "optimizer",
          stage: "clarification_preflight",
          optimizerCalls: 1,
        },
      },
    ]);
    expect(result.steps.map((step) => [step.key, step.calls])).toEqual([
      ["optimizer:decision", 2],
      ["target:baseline", 1],
      ["target:candidate", 1],
    ]);
    expect(result.steps[0]).toMatchObject({
      inputTokens: 1900,
      outputTokens: 500,
      cacheReadTokens: 1000,
      elapsedMs: 2000,
      partial: false,
    });
    expect(result.steps[2]).toMatchObject({
      outputTokens: null,
      partial: true,
    });
    expect(result.totals).toEqual({
      calls: 4,
      inputTokens: 2120,
      outputTokens: 550,
      cacheReadTokens: 1000,
      optimizerTokens: 2400,
      targetTokens: 270,
    });
  });

  it("labels workspace chat optimizer calls from the run mode", () => {
    const result = summarizeRunTokenUsage(
      [
        snapshot(
          { purpose: "optimizer" },
          { inputTokens: 10, outputTokens: 5 },
        ),
        snapshot({ purpose: "target" }, { inputTokens: 20, outputTokens: 7 }),
      ],
      { mode: "workspace_chat" },
    );
    expect(result.steps.map((step) => step.key)).toEqual([
      "optimizer:workspace",
      "target:answer",
    ]);
  });
});
