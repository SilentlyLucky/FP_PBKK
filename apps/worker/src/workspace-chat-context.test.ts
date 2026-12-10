import { describe, expect, it } from "vitest";

import { DEFAULT_CAMPUS_PROVIDER_LIMITS } from "@promptlab/providers";

import {
  buildBudgetedWorkspaceChatRewritePrompt,
  buildBudgetedWorkspaceChatPrompt,
  clipWorkspaceText,
  compactWorkspaceToolResultAtLevel,
  createWorkspaceKnowledgeEvidencePreview,
  createWorkspaceSourceReadObservation,
  utf8ByteLength,
  workspaceRetrievalHasMore,
} from "./workspace-chat-context.ts";

const systemMessage =
  "Structured decisions only; keep private reasoning hidden.";

describe("workspace chat context budgets", () => {
  it("compacts large Unicode tool history while keeping the current task and source gates", () => {
    const currentTask =
      "Bandingkan tabel biaya dan sebutkan sumber untuk setiap angka. 🧪";
    const result = buildBudgetedWorkspaceChatPrompt({
      prompt: {
        prompt: currentTask,
        sourceIds: ["selected-source-1"],
        sourceSelectionRef: "sel_workspace_1",
        retrievalStrategy: "hybrid",
        graphRetrievalAvailable: false,
        targetAvailable: true,
        targetSelection: null,
        turn: 3,
        allowSourceDetailLookup: false,
      },
      priorToolNames: ["search_verified_memory", "search_knowledge"],
      priorToolResults: [
        {
          available: true,
          resultCount: 4,
          memories: [
            {
              task: "歷史任務 🧪".repeat(2_000),
              strategy: { candidatePrompt: "長い履歴".repeat(1_000) },
            },
          ],
        },
        {
          resultCount: 8,
          limit: 8,
          hasMore: true,
          evidence: Array.from({ length: 8 }, (_, index) => ({
            chunkId: `chunk-${index}`,
            sourceId: `source-${index}`,
            sourceName: `table-${index}.md`,
            sourceRef: `docs/table-${index}.md`,
            documentVersionId: `version-${index}`,
            documentVersion: 3,
            sourceChecksum: "a".repeat(64),
            pageNumber: index + 1,
            traceId: `trace-${index}`,
            citation: `[table-${index}.md, v3, p. ${index + 1}]`,
            quote: "金額と税率".repeat(800),
            preview: "金額、税率、合計".repeat(1_000),
          })),
        },
      ],
      systemMessage,
      model: "qwen3:14b",
      requestedOutputTokens: 2_048,
      limits: DEFAULT_CAMPUS_PROVIDER_LIMITS,
    });

    expect(result.estimatedInputTokenUpperBound).toBeLessThanOrEqual(
      result.inputTokenBudget,
    );
    expect(
      result.estimatedInputTokenUpperBound +
        result.outputTokenBudget +
        DEFAULT_CAMPUS_PROVIDER_LIMITS.qwenReserveTokens,
    ).toBeLessThanOrEqual(
      DEFAULT_CAMPUS_PROVIDER_LIMITS.qwenContextWindowTokens,
    );
    expect(result.requestBodyBytes).toBeLessThanOrEqual(
      DEFAULT_CAMPUS_PROVIDER_LIMITS.maxRequestBytes,
    );
    expect(result.compactedToolResultCount).toBeGreaterThan(0);
    expect(result.requestText).toContain(currentTask);
    expect(result.requestText).toContain('"selectedSourceCount":1');
    expect(result.requestText).toContain("sel_workspace_1");
    expect(result.requestText).not.toContain("selected-source-1");
    expect(result.requestText).toContain(
      "The verified target answers after optimization",
    );
    expect(result.requestText).toContain('"const":"no_change"');
    expect(result.requestText).not.toContain("歷史任務 🧪".repeat(100));
    expect(result.tokenEstimateMethod).toBe(
      "conservative_serialized_utf8_byte_upper_bound",
    );
  });

  it("rejects a current task that cannot fit instead of truncating it", () => {
    const currentTask = "🧭 current-task ".repeat(1_000);
    expect(() =>
      buildBudgetedWorkspaceChatPrompt({
        prompt: {
          prompt: currentTask,
          sourceIds: [],
          sourceSelectionRef: "sel_empty",
          retrievalStrategy: "auto",
          graphRetrievalAvailable: false,
          targetAvailable: true,
          targetSelection: null,
          turn: 1,
          allowSourceDetailLookup: false,
        },
        priorToolNames: [],
        priorToolResults: [],
        systemMessage,
        model: "qwen3:14b",
        requestedOutputTokens: 2_048,
        limits: {
          ...DEFAULT_CAMPUS_PROVIDER_LIMITS,
          qwenInputTokenBudget: 4_096,
        },
      }),
    ).toThrow("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
  });

  it("clips Unicode on code point boundaries and reports original byte counts", () => {
    const original = "漢字🧪".repeat(100);
    const clipped = clipWorkspaceText(original, 29);

    expect(clipped.truncated).toBe(true);
    expect(clipped.originalBytes).toBe(utf8ByteLength(original));
    expect(utf8ByteLength(clipped.text)).toBeLessThanOrEqual(29);
    expect([...clipped.text].join("")).toBe(clipped.text);
    expect(clipped.text).toContain("truncated");
  });

  it("keeps citation provenance in small staged search previews", () => {
    const preview = createWorkspaceKnowledgeEvidencePreview(
      {
        id: "evidence-1",
        kind: "chunk",
        quote: "表の値は100円です。",
        documentId: "source-1",
        documentName: "価格表.md",
        sourceRef: "docs/価格表.md",
        sourceMetadata: {},
        documentVersionId: "version-1",
        documentVersion: 2,
        chunkId: "chunk-1",
        pageNumber: 4,
        heading: "Volume · lines 12-18",
        chunkContent: "表の値は100円です。".repeat(100),
        sourceChecksum: "b".repeat(64),
      },
      "trace-1",
      40,
    );

    expect(preview).toMatchObject({
      sourceId: "source-1",
      sourceName: "価格表.md",
      sourceRef: "docs/価格表.md",
      documentVersionId: "version-1",
      documentVersion: 2,
      sourceChecksum: "b".repeat(64),
      chunkId: "chunk-1",
      pageNumber: 4,
      heading: "Volume · lines 12-18",
      traceId: "trace-1",
      citation: "[価格表.md, v2, p. 4]",
      previewTruncated: true,
      previewBytes: expect.any(Number),
    });
    expect(utf8ByteLength(preview.preview as string)).toBeLessThanOrEqual(40);
  });

  it("marks staged source details as truncated without losing their provenance", () => {
    const result = createWorkspaceSourceReadObservation({
      sourceId: "source-1",
      sourceName: "測定結果.md",
      sourceRef: "docs/測定結果.md",
      chunkId: "chunk-1",
      documentVersionId: "version-1",
      documentVersion: 7,
      sourceChecksum: "c".repeat(64),
      pageNumber: 8,
      traceId: "trace-1",
      heading: "Tolerance · lines 10-12",
      quote: "公差は0.2 mmです。",
      text: "公差は0.2 mmです。".repeat(50),
      maximumTextBytes: 64,
    });

    expect(result).toMatchObject({
      available: true,
      sourceId: "source-1",
      chunkId: "chunk-1",
      documentVersionId: "version-1",
      documentVersion: 7,
      sourceChecksum: "c".repeat(64),
      pageNumber: 8,
      traceId: "trace-1",
      heading: "Tolerance · lines 10-12",
      citation: "[測定結果.md, v7, p. 8]",
      truncated: true,
      hasMore: true,
    });
    expect(utf8ByteLength(result.text as string)).toBeLessThanOrEqual(64);
  });

  it("retains page cursors and marks compacted source text for a safe reread", () => {
    const result = compactWorkspaceToolResultAtLevel(
      "get_source",
      {
        available: true,
        chunkId: "chunk-1",
        sourceId: "source-1",
        documentVersionId: "version-1",
        documentVersion: 2,
        sourceChecksum: "d".repeat(64),
        pageNumber: 4,
        window: { startByte: 0, endByte: 8_000, totalBytes: 12_000 },
        pageCursor: "page-cursor-opaque-123456",
        nextCursor: "next-cursor-opaque-123456",
        text: "A".repeat(6_000),
        textBytes: 8_000,
        totalTextBytes: 12_000,
        hasMore: true,
      },
      1,
    ) as Record<string, unknown>;

    expect(result).toMatchObject({
      chunkId: "chunk-1",
      pageNumber: 4,
      pageCursor: "page-cursor-opaque-123456",
      nextCursor: "next-cursor-opaque-123456",
      readAgainRequired: true,
      promptTextTruncated: true,
      hasMore: true,
    });
    expect(result.text).toEqual(expect.stringContaining("truncated"));
  });

  it("keeps an optional adjacent chunk ID, provenance, preview, and clipping metadata", () => {
    const result = compactWorkspaceToolResultAtLevel(
      "get_source",
      {
        available: true,
        chunkId: "chunk-1",
        sourceId: "source-1",
        sourceName: "maintenance.md",
        documentVersionId: "version-1",
        documentVersion: 2,
        sourceChecksum: "d".repeat(64),
        heading: "Section · lines 1-4",
        text: "Primary chunk",
        adjacent: {
          direction: "next",
          expanded: true,
          evidence: {
            chunkId: "chunk-2",
            sourceId: "source-1",
            sourceName: "maintenance.md",
            heading: "Section · lines 5-8",
            documentVersionId: "version-1",
            documentVersion: 2,
            sourceChecksum: "d".repeat(64),
            pageNumber: 1,
            traceId: "trace-1",
            citation: "[maintenance.md, v2, p. 1]",
            preview: "Adjacent source detail",
            previewTruncated: false,
          },
          clipping: {
            maxNeighborsPerEvidence: 1,
            maxTotalEvidence: 2,
            maxTotalUtf8Bytes: 12_288,
            expandedChunkCount: 1,
            clippedByEvidenceLimit: 0,
            clippedByUtf8Bytes: 0,
          },
        },
      },
      0,
    ) as Record<string, unknown>;

    expect(result).toMatchObject({
      heading: "Section · lines 1-4",
      adjacent: {
        direction: "next",
        expanded: true,
        evidence: {
          chunkId: "chunk-2",
          documentVersionId: "version-1",
          sourceChecksum: "d".repeat(64),
          heading: "Section · lines 5-8",
          preview: "Adjacent source detail",
        },
        clipping: { maxTotalEvidence: 2, expandedChunkCount: 1 },
      },
    });
  });

  it("budgets a larger separate rewrite request without summarizing the user prompt", () => {
    const originalPrompt = `Preserve every requirement and format. ${"Context sentence. ".repeat(80)}`;
    const result = buildBudgetedWorkspaceChatRewritePrompt({
      prompt: {
        originalPrompt,
        action: {
          action: "rewrite",
          summary: "Clarify the prompt structure.",
          changeSummary: "Make constraints explicit.",
          riskSummary: "Check every requirement remains.",
          strategy: "Group related instructions.",
        },
        turn: 2,
        sourceSelectionRef: "sel_rewrite_1",
      },
      priorToolResults: [],
      priorToolNames: [],
      systemMessage,
      model: "qwen3:14b",
      requestedOutputTokens: 8_192,
      limits: DEFAULT_CAMPUS_PROVIDER_LIMITS,
    });

    expect(result.outputTokenBudget).toBeGreaterThan(768);
    expect(result.requestText).toContain(originalPrompt);
    expect(result.requestText).toContain("complete replacement prompt");
    expect(result.requestText).toContain("sel_rewrite_1");
    expect(result.requestBodyBytes).toBeLessThanOrEqual(
      DEFAULT_CAMPUS_PROVIDER_LIMITS.maxRequestBytes,
    );
  });

  it("derives hasMore only from clipping metadata that proves omitted content", () => {
    expect(workspaceRetrievalHasMore({ clippedByEvidenceLimit: 2 })).toBe(true);
    expect(workspaceRetrievalHasMore({ clippedByEvidenceLimit: 0 })).toBe(
      false,
    );
    expect(workspaceRetrievalHasMore({ maxEvidenceItems: 5 })).toBeNull();
    expect(workspaceRetrievalHasMore(null)).toBeNull();
  });
});
