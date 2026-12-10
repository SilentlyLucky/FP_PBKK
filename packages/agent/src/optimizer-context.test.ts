import { describe, expect, it } from "vitest";
import type { EvaluationEvidencePack } from "@promptlab/contracts";

import { serializedBytes } from "./context-compaction.js";
import {
  compactCaseRunsForOptimizer,
  compactEvidencePacksForOptimizer,
  type OptimizationCaseRun,
} from "./prompt-optimization-auto.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function bigPack(caseId: string): EvaluationEvidencePack {
  return {
    caseId,
    requestedStrategy: "full_context",
    strategyUsed: "full_context",
    selectedSnapshotId: null,
    usedSnapshotId: null,
    fallbackReason: null,
    selectedSourceIds: [id(1)],
    sourceManifest: [],
    contextText: `BAB 1 ${"isi dokumen pdf ".repeat(6_000)} PENUTUP`,
    contextHash: "a".repeat(64),
    evidence: Array.from({ length: 40 }, (_, index) => ({
      id: `ev-${index}`,
      kind: "chunk" as const,
      documentId: id(1),
      documentName: "laporan.pdf",
      documentVersionId: id(2),
      documentVersion: 1,
      chunkId: id(100 + index),
      sourceChecksum: "x",
      quote: "kutipan panjang ".repeat(500),
      contentHash: "b".repeat(64),
      assertionVersionIds: [],
    })),
    graphPaths: [],
    estimatedContextTokens: 25_000,
    contextBudgetTokens: 30_000,
    clipping: {},
  } as EvaluationEvidencePack;
}

describe("optimizer context compaction", () => {
  it("sends one bounded preview for identical large retrieval packs", () => {
    const packs = ["c1", "c2", "c3"].map(bigPack);
    const full = serializedBytes(packs);
    const compact = compactEvidencePacksForOptimizer(packs);
    expect(compact).toHaveLength(1);
    expect(compact[0]!.caseIds).toEqual(["c1", "c2", "c3"]);
    expect(compact[0]!.contextPreview.startsWith("BAB 1")).toBe(true);
    expect(compact[0]!.contextPreview.endsWith("PENUTUP")).toBe(true);
    expect(compact[0]!.omittedEvidenceCount).toBe(28);
    expect(compact[0]!.evidence[0]!.chunkId).toBe(id(100));
    expect(serializedBytes(compact)).toBeLessThan(16_000);
    expect(full).toBeGreaterThan(800_000);
  });

  it("drops repeated inputs and clips long answers", () => {
    const run: OptimizationCaseRun = {
      id: "c1",
      input: "teks input panjang ".repeat(5_000),
      source: "user",
      answer: "jawaban ".repeat(5_000),
      usage: {} as OptimizationCaseRun["usage"],
      latencyMs: 10,
      verificationEvidence: null,
    };
    const [compact] = compactCaseRunsForOptimizer([run])!;
    expect(compact).not.toHaveProperty("input");
    expect(compact!.answer!.length).toBeLessThanOrEqual(4_000);
    expect(compact!.answerCharacters).toBe(run.answer!.length);
  });
});
