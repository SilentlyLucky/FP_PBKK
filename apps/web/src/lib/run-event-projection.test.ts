import { describe, expect, it } from "vitest";

import { parseOptimizationResult } from "./optimization-result";
import { projectRunEventPayloadForBrowser } from "./run-event-projection";

const size = (value: unknown) => JSON.stringify(value).length;

describe("browser projection of run events", () => {
  it("replaces the RAG target input artifact with a summary and caps evidence", () => {
    const evidence = Array.from({ length: 40 }, (_, index) => ({
      evidenceId: `e${index}`,
      quote: "kutipan ".repeat(400),
      chunkContent: "isi chunk ".repeat(500),
      documentId: "d",
      documentName: "modul.pdf",
      documentVersionId: "v",
      documentVersion: 1,
      sourceChecksum: "c",
      traceId: "t",
    }));
    const payload = {
      mode: "workspace_chat",
      text: "Jawaban",
      workspaceChat: {
        outcome: "answered",
        retrievalEvidence: evidence,
        graphEvidence: evidence,
        retrievalTraceIds: Array.from(
          { length: 50 },
          (_, index) => `t${index}`,
        ),
        targetInputArtifact: {
          format: "promptlab-workspace-target-input-v1",
          strategyUsed: "graph",
          sourceIds: ["a", "b"],
          targetInput: "x".repeat(128_000),
          targetInputBytes: 128_000,
          targetInputHash: "h",
          evidencePacks: [{ contextText: "y".repeat(64_000), evidence }],
        },
      },
    };
    const projected = projectRunEventPayloadForBrowser(
      "run.completed",
      payload,
    ) as {
      text: string;
      workspaceChat: Record<string, unknown>;
    };
    expect(size(payload)).toBeGreaterThan(500_000);
    expect(size(projected)).toBeLessThan(25_000);
    expect(projected.text).toBe("Jawaban");
    expect(projected.workspaceChat.targetInputArtifact).toMatchObject({
      strategyUsed: "graph",
      targetInputBytes: 128_000,
      targetInputHash: "h",
      sourceCount: 2,
      evidencePackCount: 1,
      evidenceCount: 40,
    });
    expect(projected.workspaceChat.retrievalEvidence).toHaveLength(12);
    expect(projected.workspaceChat.retrievalEvidenceOmitted).toBe(28);
    expect((projected.workspaceChat.retrievalTraceIds as string[]).length).toBe(
      12,
    );
    expect(payload.workspaceChat.targetInputArtifact.targetInput).toHaveLength(
      128_000,
    );
  });

  it("drops duplicated case results but keeps what the optimization UI parses", () => {
    const run = (caseId: string, text: string) => ({
      id: caseId,
      input: "soal",
      answer: text,
      requestHash: "r",
      contextHash: "c",
      usage: { inputTokens: { status: "reported", value: 10 } },
      latencyMs: 5,
      source: "user",
    });
    const answers = (caseId: string, text: string) => ({
      ...run(caseId, text),
      caseId,
      text,
    });
    const candidate = {
      id: "cand-1",
      revision: 1,
      text: "Prompt baru",
      outcome: "candidate_ready",
      testingStatus: "ready",
      caseResults: [run("k1", "jawaban baru ".repeat(300))],
      answers: [answers("k1", "jawaban baru ".repeat(300))],
    };
    const payload = {
      mode: "prompt_optimization",
      result: {
        status: "candidate_ready",
        baseline: {
          prompt: "Prompt lama",
          caseResults: [run("k1", "jawaban lama ".repeat(300))],
          answers: [answers("k1", "jawaban lama ".repeat(300))],
        },
        candidates: [candidate],
        candidate,
        latestCandidateId: "cand-1",
        reviewableCandidateId: "cand-1",
      },
    };
    const projected = projectRunEventPayloadForBrowser(
      "run.completed",
      payload,
    );
    expect(size(projected)).toBeLessThan(size(payload) / 2.5);
    const before = parseOptimizationResult(payload.result, "Prompt lama");
    const after = parseOptimizationResult(
      (projected as { result: unknown }).result,
      "Prompt lama",
    );
    expect(after).toEqual(before);
  });

  it("leaves other events untouched", () => {
    const value = { mode: "controlled_evaluation", requestHash: "r" };
    expect(projectRunEventPayloadForBrowser("run.completed", value)).toBe(
      value,
    );
    expect(
      projectRunEventPayloadForBrowser("tool.completed", { a: 1 }),
    ).toEqual({ a: 1 });
  });
});
