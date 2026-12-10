import { describe, expect, it } from "vitest";
import type { AgentScope } from "@promptlab/tools";

import {
  clipMiddle,
  collectReferenceIds,
  compactJsonToBytes,
  serializedBytes,
} from "./context-compaction.js";
import { runBoundedAgent, type AgentPlannerContext } from "./index.js";

const scope: AgentScope = {
  projectId: "0ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
  allowedSourceIds: new Set(),
  allowedChunkIds: new Set(),
  allowedHistoryMessageIds: new Set(),
  developmentCaseIds: new Set(),
  candidateIds: new Set(),
  graphEntityIds: new Set(),
  graphAssertionIds: new Set(),
};

describe("context compaction helpers", () => {
  it("keeps head and tail of long text with an explicit marker", () => {
    const text = `AWAL${"x".repeat(10_000)}AKHIR`;
    const clipped = clipMiddle(text, 500);
    expect(clipped.length).toBeLessThanOrEqual(500);
    expect(clipped.startsWith("AWAL")).toBe(true);
    expect(clipped.endsWith("AKHIR")).toBe(true);
    expect(clipped).toContain("karakter tidak ditampilkan");
    expect(clipMiddle("pendek", 500)).toBe("pendek");
  });

  it("compacts nested JSON to a byte budget while keeping IDs", () => {
    const value = {
      chunkId: "chunk-1",
      context: "a".repeat(50_000),
      items: Array.from({ length: 100 }, (_, index) => ({ id: index })),
    };
    const compacted = compactJsonToBytes(value, 4_000) as Record<
      string,
      unknown
    >;
    expect(serializedBytes(compacted)).toBeLessThanOrEqual(4_000);
    expect(compacted.chunkId).toBe("chunk-1");
    expect(compactJsonToBytes(value, 10)).toBeNull();
  });

  it("collects reference IDs for cleared results", () => {
    expect(
      collectReferenceIds({
        results: [{ chunkId: "c1" }, { chunkIds: ["c2", "c3"] }],
        entityIds: ["e1"],
      }),
    ).toEqual(["c1", "c2", "c3", "e1"]);
  });
});

describe("bounded agent tool result clearing", () => {
  it("clears the oldest raw tool result instead of failing when the budget fills", async () => {
    const contexts: AgentPlannerContext["priorToolResults"][] = [];
    let call = 0;
    const result = await runBoundedAgent({
      scope,
      maxPriorToolResultBytes: 3_000,
      handlers: {
        estimate_tokens: async () => ({
          estimatedTokens: 10,
          method: "test",
          chunkId: `chunk-${(call += 1)}`,
          payload: "z".repeat(2_000),
        }),
      },
      planner: async (context) => {
        contexts.push([...context.priorToolResults]);
        return context.turn < 3
          ? {
              summary: "Hitung token.",
              toolCalls: [
                { name: "estimate_tokens", arguments: { text: "a" } },
              ],
            }
          : { summary: "Selesai.", finish: true };
      },
    });

    expect(result.status).toBe("finished");
    const last = contexts.at(-1)!;
    expect(last).toHaveLength(2);
    expect(last[0]).toMatchObject({
      cleared: true,
      toolName: "estimate_tokens",
      referenceIds: ["chunk-1"],
    });
    expect(last[1]).toMatchObject({ chunkId: "chunk-2" });
    expect(serializedBytes(last)).toBeLessThanOrEqual(3_100);
  });

  it("runs consecutive read-only tools concurrently and keeps request order", async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let seen: readonly unknown[] = [];
    const result = await runBoundedAgent({
      scope,
      handlers: {
        get_graph_status: async () => {
          started.push("status");
          await gate;
          return { available: true, revision: 1 };
        },
        estimate_tokens: async () => {
          started.push("estimate");
          release();
          return { estimatedTokens: 3, method: "test" };
        },
      },
      planner: async (context) => {
        if (context.turn === 1) {
          return {
            summary: "Dua tool baca.",
            toolCalls: [
              { name: "get_graph_status", arguments: {} },
              { name: "estimate_tokens", arguments: { text: "abc" } },
            ],
          };
        }
        seen = context.priorToolResults;
        return { summary: "Selesai.", finish: true };
      },
    });

    expect(result.status).toBe("finished");
    // The second tool started while the first was still waiting.
    expect(started).toEqual(["status", "estimate"]);
    expect(seen).toEqual([
      { available: true, revision: 1 },
      { estimatedTokens: 3, method: "test" },
    ]);
  });
});
