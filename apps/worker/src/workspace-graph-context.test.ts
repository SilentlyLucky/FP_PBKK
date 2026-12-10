import { describe, expect, it } from "vitest";

import { utf8ByteLength } from "./workspace-chat-context.ts";
import {
  buildWorkspaceEvidenceTargetContext,
  buildWorkspaceTargetInput,
  WORKSPACE_TARGET_CONTEXT_BYTE_BUDGET,
  type WorkspaceTargetEvidencePack,
} from "./workspace-graph-context.ts";

const sourceId = "source-1";
const versionId = "version-2";
const chunkId = "chunk-3";
const checksum = "a".repeat(64);
const traceId = "trace-4";

function pack(contextText: string): WorkspaceTargetEvidencePack {
  return {
    requestedStrategy: "hybrid",
    strategyUsed: "hybrid",
    snapshotId: null,
    traceIds: [traceId],
    fallbackReason: null,
    contextText,
    evidence: [
      {
        evidenceId: "evidence-5",
        kind: "chunk",
        quote: "測定結果: 12.5 mm。".repeat(5_000),
        arithmeticCheckText: "測定結果: 12.5 mm。".repeat(5_000),
        documentId: sourceId,
        documentName: "測定結果.md",
        sourcePermission: "campus_indexer_allowed",
        sourceRef: "manuals/測定結果.md",
        documentVersionId: versionId,
        documentVersion: 2,
        sourceChecksum: checksum,
        chunkId,
        pageNumber: 7,
        traceId,
      },
    ],
  };
}

describe("bounded Workspace target evidence", () => {
  it("clips large Unicode excerpts while preserving every citation field", () => {
    const context = buildWorkspaceEvidenceTargetContext({
      prompt: "Summarize the measured result and cite the source.",
      requestedStrategy: "hybrid",
      sourceIds: [sourceId],
      graphSnapshotId: null,
      evidencePacks: [pack("表の値: 12.5 mm。".repeat(20_000))],
    });
    const target = buildWorkspaceTargetInput({
      targetContext: context,
      sourceIds: [sourceId],
      sourceManifest: null,
    });

    expect(context.truncated).toBe(true);
    expect(context.evidence).toHaveLength(1);
    expect(context.evidence[0]).toMatchObject({
      documentId: sourceId,
      documentName: "測定結果.md",
      sourcePermission: "campus_indexer_allowed",
      sourceRef: "manuals/測定結果.md",
      documentVersionId: versionId,
      documentVersion: 2,
      sourceChecksum: checksum,
      chunkId,
      pageNumber: 7,
      traceId,
      quoteTruncated: true,
    });
    expect(context.evidenceBytes).toBeLessThanOrEqual(64 * 1024);
    expect(context.textBytes).toBe(utf8ByteLength(context.text));
    expect(target.artifact).toMatchObject({
      evidenceTruncated: true,
      evidenceStatus: "evidence_included",
      traceIds: [traceId],
    });
    expect(target.artifact.targetInputBytes).toBe(utf8ByteLength(target.text));
    expect(target.artifact.targetInputBytes).toBeLessThanOrEqual(
      WORKSPACE_TARGET_CONTEXT_BYTE_BUDGET,
    );
    expect(target.text).toContain(sourceId);
    expect(target.text).toContain(versionId);
    expect(target.text).toContain(checksum);
    expect(target.text).toContain("manuals/測定結果.md");
    expect(target.text).toContain("Evidence excerpts were clipped");
    expect(target.text).not.toContain("測定結果: 12.5 mm。".repeat(100));
  });

  it("fails closed when the required user prompt cannot fit with the target envelope", () => {
    expect(() =>
      buildWorkspaceEvidenceTargetContext({
        prompt: "Current task ".repeat(4_500),
        requestedStrategy: "hybrid",
        sourceIds: [sourceId],
        graphSnapshotId: null,
        evidencePacks: [pack("short source excerpt")],
      }),
    ).toThrow("WORKSPACE_CHAT_TARGET_CONTEXT_TOO_LARGE");
  });
});
