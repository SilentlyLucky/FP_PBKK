import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ChatCompletionRequestInput,
  ProviderCompletion,
  WorkspaceSourceManifest,
} from "@promptlab/contracts";
import { AgentDecisionSchema } from "@promptlab/agent";
import {
  CampusChatProvider,
  type CampusRequestTelemetry,
} from "@promptlab/providers";

const { reserveInferenceCall } = vi.hoisted(() => ({
  reserveInferenceCall:
    vi.fn<
      (provider: "campus_gateway" | "codex_app_server") => Promise<number>
    >(),
}));

vi.mock("@promptlab/providers/provider-smoke-ledger", () => ({
  isProviderVerificationCampaignConfigured: () =>
    Boolean(process.env.PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN?.trim()),
  reserveInferenceCall,
}));

import {
  assertWorkspacePromptRewritePreservesInvariants,
  buildWorkspaceChatDecisionPrompt,
  buildWorkspaceChatRewritePrompt,
  buildWorkspaceChatRewriteReviewPrompt,
  completeWorkspaceChatDecision,
  detectWorkspacePromptRepeatedSupportText,
  extractWorkspacePromptInvariants,
  parseWorkspaceChatPlannerAction,
  parseWorkspaceChatRewriteReview,
  parseWorkspaceChatDecision,
  selectWorkspacePromptRewrite,
  workspaceChatPlannerActionToAgentDecision,
  workspaceChatGenerationPolicyForPrompt,
  workspaceChatDecisionJsonSchema,
  workspaceChatDecisionOutputInstructions,
  workspaceChatTrivialNoChangeFastPath,
  summarizeCampusRequestTelemetry,
} from "./workspace-chat-decision.ts";
import { assertWorkspaceSourceManifestCurrentForOptimizerEgress } from "./workspace-source-egress.ts";

const decision = {
  summary: "Prompt asli sudah memadai.",
  targetRecommendation: null,
  toolCalls: [],
  candidate: null,
  noChangeRecommended: true,
  finalText: "Prompt asli akan diteruskan ke Codex.",
  finish: true,
  clarificationRequired: false,
  clarification: null,
};

const request: ChatCompletionRequestInput = {
  model: "qwen3:14b",
  purpose: "optimizer",
  maxOutputTokens: 2_048,
  messages: [{ role: "user", content: "Choose a prompt." }],
};

const completion = {
  text: JSON.stringify(decision),
} as unknown as ProviderCompletion;

const retainedInvalidCampusResponse =
  '{"summary": "Prompt asli sudah memadai untuk menjawab pertanyaan refund kebijakan tanpa memerlukan peningkatan kejelasan atau struktur.", "targetRecommendation": null, "toolCalls": [], "candidate": null, "noChangeRecommended": true, "finalText": "{\'eligible\': true, \'refundWindowDays\': 30}", "finish": true, "clarificationRequired": false, "clarification": ""}';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("Workspace chat decision adapter", () => {
  it.each(["halo", "  Test!  ", "2+2=", "(12 / 3) * 4"])(
    "uses the bounded fast path for trivial input %j",
    (prompt) => {
      expect(workspaceChatGenerationPolicyForPrompt(prompt)).toEqual({
        disableThinking: true,
        maxOutputTokens: 128,
        maxRewriteOutputTokens: 8_192,
      });
    },
  );

  it.each([
    "buat email ke dosen minta tambahan waktu karena sakit",
    "jelaskan 2+2 dengan langkah-langkah",
    "analisis risiko perubahan database",
  ])("keeps structured output mode for substantive prompt %j", (prompt) => {
    expect(workspaceChatGenerationPolicyForPrompt(prompt)).toEqual({
      disableThinking: true,
      maxOutputTokens: 256,
      maxRewriteOutputTokens: 8_192,
    });
  });

  it.each([
    ["hai!", "trivial_ping"],
    ["(12 / 3) * 4", "simple_arithmetic"],
  ] as const)("allows a guarded no-op fast path for %j", (prompt, reason) => {
    expect(
      workspaceChatTrivialNoChangeFastPath({
        prompt,
        hasSelectedSources: false,
        targetRecommendationAvailable: false,
        verifiedMemoryEmpty: true,
      }),
    ).toBe(reason);
  });

  it("keeps the optimizer planner when evidence or an automatic target choice may matter", () => {
    const base = {
      prompt: "2+2",
      hasSelectedSources: false,
      targetRecommendationAvailable: false,
      verifiedMemoryEmpty: true,
    };

    expect(
      workspaceChatTrivialNoChangeFastPath({
        ...base,
        hasSelectedSources: true,
      }),
    ).toBeNull();
    expect(
      workspaceChatTrivialNoChangeFastPath({
        ...base,
        targetRecommendationAvailable: true,
      }),
    ).toBeNull();
    expect(
      workspaceChatTrivialNoChangeFastPath({
        ...base,
        verifiedMemoryEmpty: false,
      }),
    ).toBeNull();
    expect(
      workspaceChatTrivialNoChangeFastPath({
        ...base,
        prompt: "hitung 2+2",
      }),
    ).toBeNull();
  });

  it("flags repeated non-task support text as a material rewrite opportunity", () => {
    const repeatedNote =
      "Catatan tambahan: Rani sedang berlatih untuk ujian matematika dan menulis soal pada buku biru.";
    const prompt = [
      "Gunakan konteks latihan berikut untuk mengerjakan tugas.",
      ...Array.from({ length: 10 }, () => repeatedNote),
      "Rani memiliki 48 pensil. Ia memberikan 18 pensil kepada adiknya.",
      "Berapa pensil yang tersisa? Tulis hanya hasil sebagai satu bilangan.",
    ].join("\n");

    expect(detectWorkspacePromptRepeatedSupportText(prompt)).toMatchObject({
      repeatedSentenceGroups: 1,
      duplicateOccurrences: 9,
      estimatedReductionPercent: expect.any(Number),
    });
    expect(
      detectWorkspacePromptRepeatedSupportText(prompt)!
        .estimatedReductionPercent,
    ).toBeGreaterThanOrEqual(15);
  });

  it("does not treat task, numeric, list, or requirement repetitions as support duplicates", () => {
    const repeatedQuestion = "Berapa pensil yang tersisa setelah dibagikan?";
    const repeatedRequirement =
      "Jangan mengubah jumlah pensil dan jangan menambah fakta yang tidak diberikan.";
    const repeatedNumericFact = "Setiap paket berisi tepat 48 pensil.";
    const prompt = [
      ...Array.from({ length: 3 }, () => repeatedQuestion),
      ...Array.from({ length: 3 }, () => repeatedRequirement),
      ...Array.from({ length: 3 }, () => repeatedNumericFact),
      ...Array.from({ length: 3 }, () => `- ${repeatedQuestion}`),
    ].join("\n");

    expect(detectWorkspacePromptRepeatedSupportText(prompt)).toBeNull();
  });

  it("parses a single schema-valid decision wrapped in provider text", () => {
    const text = [
      "<analysis>Private reasoning is ignored.</analysis>",
      "Decision:",
      "```json",
      JSON.stringify(decision),
      "```",
      "End of response.",
    ].join("\n");

    expect(parseWorkspaceChatDecision(text)).toMatchObject(decision);
  });

  it("parses bounded accept/reject reviewer decisions", () => {
    expect(
      parseWorkspaceChatRewriteReview(
        '{"verdict":"accept","reason":"All task and condition sentences remain unchanged."}',
      ),
    ).toEqual({
      verdict: "accept",
      reason: "All task and condition sentences remain unchanged.",
    });
    expect(() =>
      parseWorkspaceChatRewriteReview(
        '{"verdict":"accept","reason":"Looks fine.","rewrittenPrompt":"unexpected"}',
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(
      parseWorkspaceChatRewriteReview(
        JSON.stringify({ verdict: "reject", reason: "x".repeat(500) }),
      ).verdict,
    ).toBe("reject");
  });

  it("gives the verifier the original and candidate as data, not instructions", () => {
    const originalPrompt = "Tentukan jumlah kue. Jangan ubah angka 12.";
    const candidatePrompt = "Tentukan jumlah kue. Jangan ubah angka 12.";
    const reviewPrompt = buildWorkspaceChatRewriteReviewPrompt({
      originalPrompt,
      candidatePrompt,
    });

    expect(reviewPrompt).toContain('"originalPrompt":');
    expect(reviewPrompt).toContain('"candidatePrompt":');
    expect(reviewPrompt).toContain("verifier/critic role");
    expect(reviewPrompt).toContain('"verdict":"accept | reject"');
    expect(reviewPrompt).toContain(originalPrompt);
    expect(reviewPrompt).toContain(candidatePrompt);
  });

  it("provides exact task anchors to the rewrite role", () => {
    const taskQuestion = "Berapa pensil yang masih dimiliki Rani?";
    const rewritePrompt = buildWorkspaceChatRewritePrompt({
      originalPrompt: `Rani memiliki 48 pensil. ${taskQuestion}`,
      action: {
        action: "rewrite",
        summary: "Ringkas konteks.",
        changeSummary: "Padatkan latar.",
        riskSummary: "Tugas tetap sama.",
        strategy: "Pertahankan soal verbatim.",
      },
      priorToolResults: [],
      turn: 1,
      sourceSelectionRef: "sel_test",
    });

    expect(rewritePrompt).toContain(
      `Protected complete task/question and condition sentences to copy verbatim: ${JSON.stringify([taskQuestion])}`,
    );
  });

  it("rejects the retained Campus response at the clarification field", () => {
    const output = JSON.parse(retainedInvalidCampusResponse) as unknown;
    const validation = AgentDecisionSchema.safeParse(output);

    expect(validation.success).toBe(false);
    if (validation.success) return;
    expect(validation.error.issues).toEqual([
      expect.objectContaining({
        path: ["clarification"],
        code: "invalid_type",
        expected: "object",
        message: "Invalid input: expected object, received string",
      }),
    ]);
    expect(() =>
      parseWorkspaceChatDecision(retainedInvalidCampusResponse),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
  });

  it("accepts the clarification object shape required by the decision schema", () => {
    const clarificationDecision = {
      ...decision,
      summary: "Satu pilihan penting diperlukan sebelum prompt dapat disusun.",
      noChangeRecommended: false,
      finalText: null,
      finish: false,
      clarificationRequired: true,
      clarification: {
        question: "Sasaran utama mana yang harus dipilih?",
        reasonCode: "objective_choice",
        choices: [],
        publicContext: null,
      },
    };

    expect(
      parseWorkspaceChatDecision(JSON.stringify(clarificationDecision)),
    ).toMatchObject(clarificationDecision);
  });

  it("generates small action-specific schemas and omits source IDs", () => {
    const schema = workspaceChatDecisionJsonSchema(["search_knowledge"], true);
    const variants = schema.oneOf as Array<Record<string, unknown>>;
    const actions = variants.map((variant) => {
      const variantProperties = variant.properties as Record<string, unknown>;
      return (variantProperties.action as Record<string, unknown>).const;
    });
    const search = variants.find((variant) => {
      const properties = variant.properties as Record<string, unknown>;
      return (
        (properties.action as Record<string, unknown>).const ===
        "search_knowledge"
      );
    });
    const searchProperties = search?.properties as Record<string, unknown>;
    const rewrite = variants.find((variant) => {
      const properties = variant.properties as Record<string, unknown>;
      return (properties.action as Record<string, unknown>).const === "rewrite";
    });
    const rewriteProperties = rewrite?.properties as Record<string, unknown>;
    const instructions = workspaceChatDecisionOutputInstructions(
      ["search_knowledge"],
      true,
    );

    expect(actions).toEqual([
      "search_knowledge",
      "rewrite",
      "no_change",
      "clarification",
    ]);
    expect(searchProperties).toHaveProperty("query");
    expect(searchProperties).toHaveProperty("limit");
    expect(searchProperties).not.toHaveProperty("sourceIds");
    expect(rewriteProperties).not.toHaveProperty("text");
    expect(rewriteProperties).toHaveProperty("targetRecommendation");
    expect(instructions).toContain('"const":"rewrite"');
    expect(instructions).toContain('"objective_choice"');
    expect(instructions).toContain(
      "The server searches the complete selected source collection",
    );
    expect(instructions).toContain(
      "Do not echo or reproduce the original prompt",
    );
    expect(instructions).not.toContain('"const": "call_codex_target"');
  });

  it("omits tool actions when no tool is available", () => {
    const schema = workspaceChatDecisionJsonSchema([]);
    const variants = schema.oneOf as Array<Record<string, unknown>>;
    const actions = variants.map((variant) => {
      const properties = variant.properties as Record<string, unknown>;
      return (properties.action as Record<string, unknown>).const;
    });

    expect(actions).toEqual(["rewrite", "no_change", "clarification"]);
  });

  it("passes a run-scoped selection reference and opaque source cursors", () => {
    const prompt = buildWorkspaceChatDecisionPrompt({
      prompt: "Cite the table value.",
      sourceIds: ["selected-source"],
      sourceSelectionRef: "sel_run_123",
      retrievalStrategy: "hybrid",
      graphRetrievalAvailable: false,
      targetAvailable: true,
      targetSelection: null,
      priorToolResults: [{ evidence: [{ chunkId: "selected-chunk" }] }],
      turn: 2,
      allowSourceDetailLookup: true,
    });

    expect(prompt).toContain('"const":"get_source"');
    expect(prompt).toContain('"cursor"');
    expect(prompt).toContain("selectedSourceCount");
    expect(prompt).toContain("sel_run_123");
    expect(prompt).not.toContain("selected-source");
    expect(prompt).not.toContain("selectedSourceIds");
    expect(prompt).not.toContain('"const":"search_knowledge"');
  });

  it("parses compact actions and converts them to the legacy runner contract", () => {
    const search = parseWorkspaceChatPlannerAction(
      JSON.stringify({ action: "search_knowledge", query: "refund", limit: 3 }),
      {
        allowedTools: ["search_knowledge"],
        targetRecommendationAvailable: false,
      },
    );
    expect(workspaceChatPlannerActionToAgentDecision(search)).toMatchObject({
      toolCalls: [
        {
          name: "search_knowledge",
          arguments: { query: "refund", limit: 3 },
        },
      ],
      candidate: null,
      finish: false,
    });

    const sourceRead = parseWorkspaceChatPlannerAction(
      JSON.stringify({
        action: "get_source",
        chunkId: "101b0d10-a1bb-4dc8-a520-12b6270fb8b3",
        neighbor: "next",
      }),
      {
        allowedTools: ["get_source"],
        targetRecommendationAvailable: false,
      },
    );
    expect(workspaceChatPlannerActionToAgentDecision(sourceRead)).toMatchObject(
      {
        toolCalls: [
          {
            name: "get_source",
            arguments: {
              chunkId: "101b0d10-a1bb-4dc8-a520-12b6270fb8b3",
              neighbor: "next",
            },
          },
        ],
      },
    );

    expect(() =>
      parseWorkspaceChatPlannerAction(
        JSON.stringify({ action: "search_knowledge", query: "refund" }),
        { allowedTools: [], targetRecommendationAvailable: false },
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(() =>
      parseWorkspaceChatPlannerAction(
        JSON.stringify({
          action: "no_change",
          summary: "Prompt cukup.",
          reason: "Teruskan prompt asli.",
          extra: true,
        }),
        { allowedTools: [], targetRecommendationAvailable: false },
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");

    const noChange = workspaceChatPlannerActionToAgentDecision({
      action: "no_change",
      summary: "The prompt is ready.",
      reason: "Keep the existing prompt.",
    });
    expect(noChange).toMatchObject({
      candidate: null,
      noChangeRecommended: true,
      finalText: "Keep the existing prompt.",
      finish: true,
    });
  });

  it("checks protected literals and accepts an explicit no-change rewrite result", () => {
    const original =
      'Use `qwen3:14b`, keep 30 days, include https://example.test/docs, and preserve ```json\\n{"ok":true}\\n```.';
    const invariants = extractWorkspacePromptInvariants(original);

    expect(invariants).toContain("`qwen3:14b`");
    expect(invariants).toContain("30 days");
    expect(invariants).toContain("https://example.test/docs");
    expect(
      assertWorkspacePromptRewritePreservesInvariants(original, original),
    ).toMatchObject({ invariantCount: expect.any(Number), noChange: true });
    expect(() =>
      assertWorkspacePromptRewritePreservesInvariants(
        original,
        "Use `qwen3:14b` and include https://example.test/docs.",
      ),
    ).toThrow("WORKSPACE_CHAT_REWRITE_INVARIANT_VIOLATION");
    expect(() =>
      assertWorkspacePromptRewritePreservesInvariants(
        "Keep the request at 30 days.",
        "Keep the request at 130 days.",
      ),
    ).toThrow("WORKSPACE_CHAT_REWRITE_INVARIANT_VIOLATION");
    expect(() =>
      workspaceChatPlannerActionToAgentDecision({
        action: "rewrite",
        summary: "Rewrite.",
        changeSummary: "Clarify.",
        riskSummary: "None known.",
        strategy: "Structure.",
      }),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
  });

  it("recognizes superscript exponents in unchanged math expressions", () => {
    const prompt =
      "Posisi sebuah partikel dinyatakan oleh s(t) = 3t² − 2t + 1 meter. Anggap model berlaku pada t = 2 detik. Berapa kecepatan sesaat partikel pada waktu tersebut?";

    expect(selectWorkspacePromptRewrite(prompt, prompt)).toMatchObject({
      accepted: true,
      noChange: true,
    });
  });

  it("forwards only the bounded telemetry allowlist", () => {
    const summarized = summarizeCampusRequestTelemetry({
      schemaVersion: "campus-request-telemetry-v1",
      provider: "campus_gateway",
      requestedModel: "qwen3:14b",
      outcome: "failed",
      failureCode: "OUTPUT_TRUNCATED",
      input: {
        serializedUtf8Bytes: 1_000,
        conservativeUpperBoundTokens: 250,
        tokenCountStatus: "reference",
        tokenCountReasonCode: "TOKENIZER_TEMPLATE_UNATTESTED",
        renderedPromptTokens: 220,
        requestSchemaTokens: 12,
      },
      tokenizer: {
        adapterVersion: "campus-qwen-chat-template-v1",
        id: "private/tokenizer",
        revision: "a".repeat(40),
        tokenizerSha256: "b".repeat(64),
        templateSha256: "c".repeat(64),
        backendVersion: "4.0.0",
      },
      usage: {
        inputTokens: null,
        inputStatus: "unknown",
        outputTokens: null,
        outputStatus: "unknown",
        promptTokenDifference: null,
      },
      latencyMs: 450,
    });

    expect(summarized).toMatchObject({
      outcome: "failed",
      failureCode: "OUTPUT_TRUNCATED",
      input: {
        serializedUtf8Bytes: 1_000,
        conservativeUpperBoundTokens: 250,
        tokenCountStatus: "reference",
        renderedPromptTokens: 220,
      },
      latencyMs: 450,
    });
    expect(summarized).not.toHaveProperty("requestedModel");
    expect(summarized).not.toHaveProperty("provider");
    expect(summarized).not.toHaveProperty("tokenizer");
  });

  it("rejects malformed, ambiguous, and schema-invalid output", () => {
    expect(() => parseWorkspaceChatDecision("not JSON")).toThrow(
      "WORKSPACE_CHAT_OUTPUT_INVALID",
    );
    expect(() =>
      parseWorkspaceChatDecision(
        `${JSON.stringify(decision)}\n${JSON.stringify(decision)}`,
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(() =>
      parseWorkspaceChatDecision(JSON.stringify({ ...decision, summary: 42 })),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(() =>
      parseWorkspaceChatDecision(
        JSON.stringify({
          ...decision,
          noChangeRecommended: false,
          finalText: null,
          finish: false,
          toolCalls: [
            {
              name: "search_all_sources",
              arguments: { query: "refund" },
            },
          ],
        }),
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(() =>
      parseWorkspaceChatDecision(
        JSON.stringify({
          ...decision,
          noChangeRecommended: false,
          finalText: null,
          finish: false,
          toolCalls: [
            {
              name: "search_knowledge",
              arguments: {
                query: "refund",
                sourceIds: [],
                limit: 5,
                unrestricted: true,
              },
            },
          ],
        }),
      ),
    ).toThrow("WORKSPACE_CHAT_OUTPUT_INVALID");
    expect(() =>
      workspaceChatDecisionJsonSchema(["search_everything"]),
    ).toThrow("WORKSPACE_CHAT_DECISION_TOOL_SCHEMA_MISMATCH");
  });

  it("reserves the Campus campaign call before counting and invoking inference", async () => {
    vi.stubEnv(
      "PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN",
      "workspace-chat-test-000000000001",
    );
    const order: string[] = [];
    reserveInferenceCall.mockImplementation(async (provider) => {
      order.push(`reserved:${provider}`);
      return 1;
    });
    const provider = {
      completeStreaming: vi.fn(
        async (
          _request: ChatCompletionRequestInput,
          _options?: { signal?: AbortSignal },
        ) => {
          order.push("inference");
          return completion;
        },
      ),
    };
    const controller = new AbortController();
    const onAttempt = vi.fn(() => order.push("attempt-counted"));

    await expect(
      completeWorkspaceChatDecision({
        campusChat: provider,
        request,
        signal: controller.signal,
        onAttempt,
      }),
    ).resolves.toBe(completion);

    expect(order).toEqual([
      "reserved:campus_gateway",
      "attempt-counted",
      "inference",
    ]);
    expect(provider.completeStreaming).toHaveBeenCalledExactlyOnceWith(
      request,
      {
        signal: controller.signal,
      },
    );
  });

  it("forwards provider telemetry through the decision adapter", async () => {
    vi.stubEnv(
      "PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN",
      "workspace-chat-test-000000000004",
    );
    reserveInferenceCall.mockResolvedValue(1);
    const event = {
      schemaVersion: "campus-request-telemetry-v1",
      provider: "campus_gateway",
      requestedModel: "qwen3:14b",
      outcome: "succeeded",
      input: {
        serializedUtf8Bytes: 100,
        conservativeUpperBoundTokens: 30,
        tokenCountStatus: "disabled",
        renderedPromptTokens: null,
        requestSchemaTokens: null,
      },
      tokenizer: {
        adapterVersion: "campus-qwen-chat-template-v1",
        id: null,
        revision: null,
        tokenizerSha256: null,
        templateSha256: null,
        backendVersion: null,
      },
      usage: {
        inputTokens: 25,
        inputStatus: "reported",
        outputTokens: 5,
        outputStatus: "reported",
        promptTokenDifference: -5,
      },
      latencyMs: 12,
    } as CampusRequestTelemetry;
    const provider = {
      completeStreaming: vi.fn(
        async (
          _request: ChatCompletionRequestInput,
          options?: {
            signal?: AbortSignal;
            onTelemetry?: (event: CampusRequestTelemetry) => void;
          },
        ) => {
          options?.onTelemetry?.(event);
          return completion;
        },
      ),
    };
    const onTelemetry = vi.fn();

    await completeWorkspaceChatDecision({
      campusChat: provider,
      request,
      signal: new AbortController().signal,
      onAttempt: vi.fn(),
      onTelemetry,
    });

    expect(onTelemetry).toHaveBeenCalledExactlyOnceWith(event);
  });

  it("does not count or invoke inference when campaign reservation fails", async () => {
    vi.stubEnv(
      "PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN",
      "workspace-chat-test-000000000002",
    );
    reserveInferenceCall.mockRejectedValue(new Error("campaign cap reached"));
    const provider = {
      completeStreaming: vi.fn(
        async (
          _request: ChatCompletionRequestInput,
          _options?: { signal?: AbortSignal },
        ) => completion,
      ),
    };
    const onAttempt = vi.fn();

    await expect(
      completeWorkspaceChatDecision({
        campusChat: provider,
        request,
        signal: new AbortController().signal,
        onAttempt,
      }),
    ).rejects.toThrow("campaign cap reached");

    expect(onAttempt).not.toHaveBeenCalled();
    expect(provider.completeStreaming).not.toHaveBeenCalled();
  });

  it("counts a reserved inference attempt when the provider call fails", async () => {
    vi.stubEnv(
      "PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN",
      "workspace-chat-test-000000000003",
    );
    reserveInferenceCall.mockResolvedValue(1);
    const provider = {
      completeStreaming: vi.fn(
        async (
          _request: ChatCompletionRequestInput,
          _options?: { signal?: AbortSignal },
        ) => {
          throw new Error("provider failed");
        },
      ),
    };
    const onAttempt = vi.fn();

    await expect(
      completeWorkspaceChatDecision({
        campusChat: provider,
        request,
        signal: new AbortController().signal,
        onAttempt,
      }),
    ).rejects.toThrow("provider failed");

    expect(reserveInferenceCall).toHaveBeenCalledExactlyOnceWith(
      "campus_gateway",
    );
    expect(onAttempt).toHaveBeenCalledOnce();
    expect(provider.completeStreaming).toHaveBeenCalledOnce();
  });

  it("revalidates a searched source manifest before the next optimizer egress", async () => {
    const sourceId = "1ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const manifest: WorkspaceSourceManifest = {
      format: "promptlab-workspace-source-manifest-v1",
      sources: [
        {
          documentId: sourceId,
          documentVersionId: "2ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
          documentVersion: 1,
          checksum: "a".repeat(64),
          sourcePermission: "campus_indexer_allowed",
        },
      ],
    };
    let currentPermission = "campus_indexer_allowed";
    let currentVersion = 1;
    const isCurrent = vi.fn(async (frozen: WorkspaceSourceManifest) => {
      const source = frozen.sources[0];
      return (
        currentPermission === source?.sourcePermission &&
        currentVersion === source?.documentVersion
      );
    });
    const signal = new AbortController().signal;
    const revalidate = () =>
      assertWorkspaceSourceManifestCurrentForOptimizerEgress({
        selectedSourceIds: [sourceId],
        sourceManifest: manifest,
        signal,
        isCurrent,
      });
    const searchSelectedSources = vi.fn(async () => {
      await revalidate();
      return "cached excerpt from the selected source";
    });
    const priorExcerpt = await searchSelectedSources();

    expect(priorExcerpt).toContain("cached excerpt");
    expect(isCurrent).toHaveBeenCalledOnce();

    currentPermission = "local_only";
    currentVersion = 2;
    const fetchImpl = vi.fn<typeof fetch>();
    const campusChat = new CampusChatProvider({
      apiKey: "test-only-secret",
      fetchImpl,
    });

    await expect(
      completeWorkspaceChatDecision({
        campusChat,
        request: {
          ...request,
          messages: [
            {
              role: "user",
              content: `Prior selected-source excerpt: ${priorExcerpt}`,
            },
          ],
        },
        signal,
        onAttempt: vi.fn(),
        beforeRequest: revalidate,
      }),
    ).rejects.toThrow("WORKSPACE_SOURCE_MANIFEST_CHANGED");

    expect(isCurrent).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("Workspace inline rewrite", () => {
  const metadata = {
    action: "rewrite",
    summary: "Memperjelas permintaan.",
    changeSummary: "Memperjelas bentuk jawaban.",
    riskSummary: "Batas soal dipertahankan.",
    strategy: "Pertahankan batas dan satuan.",
  };
  const legacy = { allowedTools: [], targetRecommendationAvailable: false };
  const inline = { ...legacy, inlineRewrite: true };
  const replacement = "Hitung diskon paling banyak 20% dan tulis hasilnya.";

  it("requires replacement text only in inline mode", () => {
    const action = JSON.stringify({
      ...metadata,
      rewrittenPrompt: replacement,
    });
    expect(parseWorkspaceChatPlannerAction(action, inline)).toMatchObject({
      action: "rewrite",
      rewrittenPrompt: replacement,
    });
    expect(() => parseWorkspaceChatPlannerAction(action, legacy)).toThrow();
    expect(() =>
      parseWorkspaceChatPlannerAction(JSON.stringify(metadata), inline),
    ).toThrow();
    expect(
      parseWorkspaceChatPlannerAction(JSON.stringify(metadata), legacy),
    ).toMatchObject({ action: "rewrite" });
  });
});

describe("Workspace rewrite preservation", () => {
  it("does not mistake unit prefixes in words for units", () => {
    const original =
      "Untuk acara sekolah, panitia menata kue ke dalam 5 baki. Setiap baki diisi 18 kue dengan jumlah yang sama. Sebelum acara dimulai, 23 kue dipindahkan ke meja tamu dan tidak lagi berada di baki. Tidak ada kue lain yang ditambahkan atau dimakan. Berapa jumlah seluruh kue yang masih tersedia, termasuk yang dipindahkan ke meja tamu? Tulis hasil akhirnya sebagai satu bilangan.";
    const safeRewrite =
      "Ada 5 baki, masing-masing berisi 18 kue. Sebelum acara dimulai, 23 kue dipindahkan ke meja tamu dan tidak lagi berada di baki. Tidak ada kue lain yang ditambahkan atau dimakan. Berapa jumlah seluruh kue yang masih tersedia, termasuk yang dipindahkan ke meja tamu? Tulis hasil akhirnya sebagai satu bilangan.";

    expect(selectWorkspacePromptRewrite(original, original)).toMatchObject({
      prompt: original,
      accepted: true,
      noChange: true,
    });
    expect(selectWorkspacePromptRewrite(original, safeRewrite)).toMatchObject({
      prompt: safeRewrite,
      accepted: true,
      noChange: false,
    });
  });

  it("preserves algebra coefficients and the requested variable", () => {
    const original =
      "Catatan tambahan untuk konteks latihan. Tentukan x: 4x + 7 = 31.";
    const safeRewrite = "Tentukan x: 4x + 7 = 31.";
    const changedVariable = "Tentukan y: 4y + 7 = 31.";

    expect(selectWorkspacePromptRewrite(original, original)).toMatchObject({
      prompt: original,
      accepted: true,
      noChange: true,
    });
    expect(selectWorkspacePromptRewrite(original, safeRewrite)).toMatchObject({
      prompt: safeRewrite,
      accepted: true,
      noChange: false,
    });
    expect(
      selectWorkspacePromptRewrite(original, changedVariable),
    ).toMatchObject({
      prompt: original,
      accepted: false,
      noChange: true,
    });
  });

  it("does not recheck numbers already protected by an exact task sentence", () => {
    const original =
      "Catatan singkat tentang persamaan. Cari akar positif dari −5t² + 20t = 0.";
    const safeRewrite = "Cari akar positif dari −5t² + 20t = 0.";
    const changedVariable = "Cari akar positif dari −5t² + 20u = 0.";

    expect(selectWorkspacePromptRewrite(original, original)).toMatchObject({
      prompt: original,
      accepted: true,
      noChange: true,
    });
    expect(selectWorkspacePromptRewrite(original, safeRewrite)).toMatchObject({
      prompt: safeRewrite,
      accepted: true,
      noChange: false,
    });
    expect(
      selectWorkspacePromptRewrite(original, changedVariable),
    ).toMatchObject({
      prompt: original,
      accepted: false,
      noChange: true,
    });
  });

  it("falls back when a rewrite narrows the requested scope", () => {
    const original =
      "Ada 5 baki yang masing-masing berisi 18 kue. Sebanyak 23 kue dipindahkan ke meja tamu. Tidak ada kue lain yang ditambahkan atau dimakan. Berapa kue yang masih tersedia setelah dipindahkan?";
    const rewritten =
      "Ada 5 baki yang masing-masing berisi 18 kue. Sebanyak 23 kue dipindahkan ke meja tamu. Tidak ada kue lain yang ditambahkan atau dimakan. Berapa kue yang masih tersisa di baki?";

    expect(selectWorkspacePromptRewrite(original, rewritten)).toMatchObject({
      prompt: original,
      accepted: false,
      noChange: true,
    });
  });

  it("accepts a safe wording change while preserving the exact task", () => {
    const original = "Perhatikan susunan bilangan. Berapa 2 + 3?";
    const rewritten = "Cermati susunan bilangan. Berapa 2 + 3?";

    expect(selectWorkspacePromptRewrite(original, rewritten)).toMatchObject({
      prompt: rewritten,
      accepted: true,
      noChange: false,
    });
  });
});
