import type { AgentToolCall } from "@promptlab/contracts";
import type { WorkspaceSourcePage } from "./workspace-source-pagination.ts";
import {
  DEFAULT_CAMPUS_PROVIDER_LIMITS,
  estimateCampusPromptTokenUpperBoundFromUtf8Bytes,
  type CampusProviderLimits,
} from "@promptlab/providers";
import type { RetrievalResult } from "@promptlab/db";

import {
  buildWorkspaceChatRewritePrompt,
  buildWorkspaceChatRewriteReviewPrompt,
  buildWorkspaceChatDecisionPrompt,
  type WorkspaceChatDecisionPromptInput,
} from "./workspace-chat-decision.ts";

const utf8 = new TextEncoder();
export const WORKSPACE_CHAT_MAX_RETAINED_TOOL_RESULT_BYTES = 64 * 1024;

export function vllmWorkspaceChatProviderLimitsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CampusProviderLimits {
  const configuredLimit = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  return {
    ...DEFAULT_CAMPUS_PROVIDER_LIMITS,
    qwenContextWindowTokens: configuredLimit(
      "PROMPTLAB_VLLM_CONTEXT_WINDOW_TOKENS",
      8_192,
    ),
    qwenInputTokenBudget: configuredLimit(
      "PROMPTLAB_VLLM_INPUT_TOKEN_BUDGET",
      7_168,
    ),
    qwenOutputTokenBudget: configuredLimit(
      "PROMPTLAB_VLLM_OUTPUT_TOKEN_BUDGET",
      1_536,
    ),
    qwenReserveTokens: configuredLimit("PROMPTLAB_VLLM_RESERVE_TOKENS", 512),
  };
}

export type WorkspaceChatTokenEstimateMethod =
  | "conservative_serialized_utf8_byte_upper_bound"
  | "vllm_tokenizer_count_with_margin";

export type WorkspaceChatInputTokenCounter = (
  messages: readonly { readonly role: string; readonly content: string }[],
  requestFraming: Readonly<Record<string, unknown>>,
) => Promise<number>;

/** Added to the tokenizer count so chat-template overhead is never undercounted. */
const VLLM_TOKENIZER_SAFETY_TOKENS = 64;
const VLLM_TOKENIZER_TIMEOUT_MS = 10_000;

/**
 * Exact input-token count from the local vLLM tokenizer (`/tokenize`), which
 * applies the model's own chat template. Fails closed: a tokenizer error stops
 * the run instead of silently falling back to a byte estimate.
 */
export function vllmWorkspaceChatTokenCounter(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): WorkspaceChatInputTokenCounter | null {
  const baseUrl = env.PROMPTLAB_VLLM_BASE_URL?.trim();
  if (!baseUrl) return null;
  let tokenizeUrl: string;
  try {
    tokenizeUrl = `${new URL(baseUrl).origin}/tokenize`;
  } catch {
    return null;
  }
  const apiKey = env.PROMPTLAB_VLLM_API_KEY?.trim();
  return async (messages, requestFraming) => {
    const response = await fetchImpl(tokenizeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model: requestFraming.model, messages }),
      signal: AbortSignal.timeout(VLLM_TOKENIZER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("WORKSPACE_CHAT_TOKENIZER_UNAVAILABLE");
    const body = (await response.json()) as { count?: unknown };
    if (
      typeof body.count !== "number" ||
      !Number.isSafeInteger(body.count) ||
      body.count < 0
    ) {
      throw new Error("WORKSPACE_CHAT_TOKENIZER_UNAVAILABLE");
    }
    return body.count + VLLM_TOKENIZER_SAFETY_TOKENS;
  };
}

export function utf8ByteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

/** Clips only optional tool content, preserves code points, and marks the cut. */
export function clipWorkspaceText(
  value: string,
  maximumBytes: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = utf8ByteLength(value);
  if (originalBytes <= maximumBytes) {
    return { text: value, truncated: false, originalBytes };
  }
  const marker = " …[truncated]";
  const markerBytes = utf8ByteLength(marker);
  const prefixBudget = Math.max(0, maximumBytes - markerBytes);
  let text = "";
  let bytes = 0;
  for (const codePoint of value) {
    const codePointBytes = utf8ByteLength(codePoint);
    if (bytes + codePointBytes > prefixBudget) break;
    text += codePoint;
    bytes += codePointBytes;
  }
  const marked = maximumBytes >= markerBytes ? `${text}${marker}` : text;
  return { text: marked, truncated: true, originalBytes };
}

export function compactWorkspaceToolResultForPlanner(
  name: AgentToolCall["name"],
  result: unknown,
  remainingBytes: number,
): unknown {
  const maximum = Math.max(0, Math.trunc(remainingBytes));
  for (let level = 0; level <= 4; level += 1) {
    const candidate = compactWorkspaceToolResultAtLevel(name, result, level);
    if (serializedByteLength(candidate) <= maximum) return candidate;
  }
  throw new Error("WORKSPACE_CHAT_TOOL_CONTEXT_BUDGET_EXCEEDED");
}

export function compactWorkspaceToolResultAtLevel(
  name: AgentToolCall["name"],
  result: unknown,
  level: number,
): unknown {
  const record = asRecord(result);
  if (!record) return compactGeneric(result, level);
  switch (name) {
    case "search_verified_memory":
      return compactMemoryResult(record, level);
    case "search_knowledge":
      return compactKnowledgeResult(record, level);
    case "get_source":
      return compactSourceResult(record, level);
    case "search_graph_entities":
    case "get_graph_evidence":
      return compactGraphResult(record, level);
    default:
      return compactGeneric(record, level);
  }
}

export function serializedByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value ?? null));
}

export function workspaceEvidenceCitation(input: {
  sourceName: string;
  documentVersion: number;
  pageNumber: number | null;
}): string {
  const page = input.pageNumber === null ? "" : `, p. ${input.pageNumber}`;
  return `[${input.sourceName}, v${input.documentVersion}${page}]`;
}

export function createWorkspaceKnowledgeEvidencePreview(
  item: RetrievalResult["evidence"][number],
  traceId: string,
  maximumPreviewBytes = 400,
): Record<string, unknown> {
  const sourceName = clipWorkspaceText(item.documentName, 180);
  const sourceRef = clipWorkspaceText(item.sourceRef ?? "", 240);
  const heading = clipWorkspaceText(item.heading ?? "", 240);
  const preview = clipWorkspaceText(
    item.chunkContent || item.quote,
    maximumPreviewBytes,
  );
  const quote = clipWorkspaceText(item.quote, 320);
  const quoteText = preview.text.includes(quote.text) ? "" : quote.text;
  return {
    evidenceId: item.id,
    chunkId: item.chunkId,
    sourceId: item.documentId,
    sourceName: sourceName.text,
    heading: heading.text || null,
    headingTruncated: heading.truncated,
    sourcePermission: "campus_indexer_allowed",
    sourceRef: sourceRef.text || null,
    sourceNameTruncated: sourceName.truncated,
    sourceRefTruncated: sourceRef.truncated,
    documentVersionId: item.documentVersionId,
    documentVersion: item.documentVersion,
    sourceChecksum: item.sourceChecksum,
    pageNumber: item.pageNumber,
    traceId,
    citation: workspaceEvidenceCitation({
      sourceName: sourceName.text,
      documentVersion: item.documentVersion,
      pageNumber: item.pageNumber,
    }),
    ...(quoteText ? { quote: quoteText } : {}),
    quoteTruncated: quote.truncated && Boolean(quoteText),
    preview: preview.text,
    previewTruncated: preview.truncated,
    previewBytes: utf8ByteLength(preview.text),
  };
}

export function workspaceRetrievalHasMore(clipping: unknown): boolean | null {
  const record = asRecord(clipping);
  if (!record) return null;
  const countKeys = [
    "clippedByEvidenceLimit",
    "clippedChunks",
    "clippedPathsByEvidenceLimit",
    "clippedPathsByContextBudget",
    "clippedPaths",
  ];
  const booleanKeys = [
    "pathLimitApplied",
    "graphScanClipped",
    "sourceScopeClipped",
  ];
  const hasKnownSignal =
    countKeys.some((key) => typeof record[key] === "number") ||
    booleanKeys.some((key) => typeof record[key] === "boolean");
  if (!hasKnownSignal) return null;
  return (
    countKeys.some(
      (key) => typeof record[key] === "number" && record[key]! > 0,
    ) || booleanKeys.some((key) => record[key] === true)
  );
}

export function createWorkspaceSourceReadObservation(input: {
  sourceId: string;
  sourceName: string;
  sourceRef: string | null;
  chunkId: string;
  documentVersionId: string;
  documentVersion: number;
  sourceChecksum: string;
  pageNumber: number | null;
  traceId: string;
  heading?: string | null;
  quote: string;
  text: string;
  page?: WorkspaceSourcePage;
  maximumTextBytes?: number;
}): Record<string, unknown> {
  const sourceName = clipWorkspaceText(input.sourceName, 180);
  const sourceRef = clipWorkspaceText(input.sourceRef ?? "", 240);
  const excerpt = clipWorkspaceText(
    input.text,
    input.maximumTextBytes ?? 32_768,
  );
  const quote = clipWorkspaceText(input.quote, 320);
  const quoteText =
    input.page || excerpt.text.includes(quote.text) ? "" : quote.text;
  return {
    available: true,
    sourceId: input.sourceId,
    sourceName: sourceName.text,
    sourcePermission: "campus_indexer_allowed",
    sourceRef: sourceRef.text || null,
    sourceNameTruncated: sourceName.truncated,
    sourceRefTruncated: sourceRef.truncated,
    chunkId: input.chunkId,
    heading: clipWorkspaceText(input.heading ?? "", 240).text || null,
    documentVersionId: input.documentVersionId,
    documentVersion: input.documentVersion,
    sourceChecksum: input.sourceChecksum,
    pageNumber: input.pageNumber,
    traceId: input.traceId,
    citation: workspaceEvidenceCitation({
      sourceName: sourceName.text,
      documentVersion: input.documentVersion,
      pageNumber: input.pageNumber,
    }),
    ...(quoteText ? { quote: quoteText } : {}),
    quoteTruncated: quote.truncated && Boolean(quoteText),
    text: excerpt.text,
    characterCount: input.text.length,
    textBytes: input.page?.returnedBytes ?? excerpt.originalBytes,
    totalTextBytes: input.page?.totalBytes ?? excerpt.originalBytes,
    returnedTextBytes: utf8ByteLength(excerpt.text),
    ...(input.page
      ? {
          window: {
            startByte: input.page.startByte,
            endByte: input.page.endByte,
            totalBytes: input.page.totalBytes,
          },
          pageCursor: input.page.pageCursor,
          nextCursor: input.page.nextCursor,
        }
      : {}),
    truncated: input.page?.hasMore ?? excerpt.truncated,
    hasMore: input.page?.hasMore ?? excerpt.truncated,
    readAgainRequired: false,
  };
}

export interface BudgetedWorkspaceChatPrompt {
  requestText: string;
  estimatedInputTokenUpperBound: number;
  inputTokenBudget: number;
  outputTokenBudget: number;
  requestBodyBytes: number;
  priorToolResultBytes: number;
  compactedToolResultCount: number;
  tokenEstimateMethod: WorkspaceChatTokenEstimateMethod;
}

/**
 * Builds the optimizer request under the same conservative UTF-8 bound used
 * by CampusProvider. It compacts only prior tool observations; the current
 * prompt, retrieval gates, selected-source IDs, and output contract stay fixed.
 */
export async function buildBudgetedWorkspaceChatPrompt(input: {
  countInputTokens?: WorkspaceChatInputTokenCounter | undefined;
  prompt: Omit<WorkspaceChatDecisionPromptInput, "priorToolResults">;
  priorToolResults: readonly unknown[];
  priorToolNames: readonly AgentToolCall["name"][];
  systemMessage: string;
  model: string;
  requestedOutputTokens: number;
  limits: CampusProviderLimits;
}): Promise<BudgetedWorkspaceChatPrompt> {
  if (input.priorToolResults.length !== input.priorToolNames.length) {
    throw new Error("WORKSPACE_CHAT_TOOL_HISTORY_INVALID");
  }
  const outputTokenBudget = Math.min(
    input.requestedOutputTokens,
    input.limits.qwenOutputTokenBudget,
    input.limits.qwenContextWindowTokens - input.limits.qwenReserveTokens - 1,
  );
  const inputTokenBudget = Math.min(
    input.limits.qwenInputTokenBudget,
    input.limits.qwenContextWindowTokens -
      outputTokenBudget -
      input.limits.qwenReserveTokens,
  );
  if (outputTokenBudget < 1 || inputTokenBudget < 1) {
    throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
  }

  let lastEstimate: BudgetedWorkspaceChatPrompt | null = null;
  const latestSourceReadIndex = input.priorToolNames.lastIndexOf("get_source");
  const latestToolResultIndex = input.priorToolResults.length - 1;
  for (let level = 0; level <= 4; level += 1) {
    const priorToolResults = input.priorToolResults.map((result, index) => {
      const name = input.priorToolNames[index]!;
      const stale = latestSourceReadIndex > index;
      const resultLevel =
        index === latestToolResultIndex && name === "get_source"
          ? Math.min(level, 1)
          : index === latestToolResultIndex && name === "search_knowledge"
            ? Math.min(level, 2)
            : index === latestToolResultIndex &&
                (name === "search_graph_entities" ||
                  name === "get_graph_evidence")
              ? Math.min(level, 1)
              : stale && name === "get_source"
                ? Math.max(level, 3)
                : stale && name === "search_knowledge"
                  ? Math.max(level, 2)
                  : name === "search_verified_memory"
                    ? Math.max(level, 1)
                    : level;
      return compactWorkspaceToolResultAtLevel(name, result, resultLevel);
    });
    const requestText = buildWorkspaceChatDecisionPrompt({
      ...input.prompt,
      priorToolResults,
    });
    const messages = [
      { role: "system", content: input.systemMessage },
      { role: "user", content: requestText },
    ];
    const requestFraming = {
      model: input.model,
      max_tokens: outputTokenBudget,
      stream: true,
      stream_options: { include_usage: true },
      think: false,
    };
    const estimatedInputTokenUpperBound = input.countInputTokens
      ? await input.countInputTokens(messages, requestFraming)
      : estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
          messages,
          requestFraming,
        );
    const requestBodyBytes = serializedByteLength({
      ...requestFraming,
      messages,
    });
    const priorToolResultBytes = serializedByteLength(priorToolResults);
    const compactedToolResultCount = priorToolResults.filter(
      (result, index) =>
        serializedByteLength(result) !==
        serializedByteLength(input.priorToolResults[index]),
    ).length;
    lastEstimate = {
      requestText,
      estimatedInputTokenUpperBound,
      inputTokenBudget,
      outputTokenBudget,
      requestBodyBytes,
      priorToolResultBytes,
      compactedToolResultCount,
      tokenEstimateMethod: input.countInputTokens
        ? "vllm_tokenizer_count_with_margin"
        : "conservative_serialized_utf8_byte_upper_bound",
    };
    if (
      estimatedInputTokenUpperBound <= inputTokenBudget &&
      estimatedInputTokenUpperBound +
        outputTokenBudget +
        input.limits.qwenReserveTokens <=
        input.limits.qwenContextWindowTokens &&
      requestBodyBytes <= input.limits.maxRequestBytes
    ) {
      return lastEstimate;
    }
  }
  throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
}

export interface BudgetedWorkspaceChatRewritePrompt {
  requestText: string;
  estimatedInputTokenUpperBound: number;
  inputTokenBudget: number;
  outputTokenBudget: number;
  requestBodyBytes: number;
  priorToolResultBytes: number;
  compactedToolResultCount: number;
  tokenEstimateMethod: WorkspaceChatTokenEstimateMethod;
}

export async function buildBudgetedWorkspaceChatRewritePrompt(input: {
  countInputTokens?: WorkspaceChatInputTokenCounter | undefined;
  prompt: Omit<
    Parameters<typeof buildWorkspaceChatRewritePrompt>[0],
    "priorToolResults"
  >;
  priorToolResults: readonly unknown[];
  priorToolNames: readonly AgentToolCall["name"][];
  systemMessage: string;
  model: string;
  requestedOutputTokens: number;
  limits: CampusProviderLimits;
}): Promise<BudgetedWorkspaceChatRewritePrompt> {
  if (input.priorToolResults.length !== input.priorToolNames.length) {
    throw new Error("WORKSPACE_CHAT_TOOL_HISTORY_INVALID");
  }
  const outputTokenBudget = Math.min(
    input.requestedOutputTokens,
    input.limits.qwenOutputTokenBudget,
    input.limits.qwenContextWindowTokens - input.limits.qwenReserveTokens - 1,
  );
  const inputTokenBudget = Math.min(
    input.limits.qwenInputTokenBudget,
    input.limits.qwenContextWindowTokens -
      outputTokenBudget -
      input.limits.qwenReserveTokens,
  );
  if (outputTokenBudget < 1 || inputTokenBudget < 1) {
    throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
  }

  const latestSourceReadIndex = input.priorToolNames.lastIndexOf("get_source");
  const latestToolResultIndex = input.priorToolResults.length - 1;
  for (let level = 0; level <= 4; level += 1) {
    const priorToolResults = input.priorToolResults.map((result, index) => {
      const name = input.priorToolNames[index]!;
      const stale = latestSourceReadIndex > index;
      const resultLevel =
        index === latestToolResultIndex && name === "get_source"
          ? Math.min(level, 1)
          : index === latestToolResultIndex && name === "search_knowledge"
            ? Math.min(level, 2)
            : index === latestToolResultIndex &&
                (name === "search_graph_entities" ||
                  name === "get_graph_evidence")
              ? Math.min(level, 1)
              : stale && name === "get_source"
                ? Math.max(level, 3)
                : stale && name === "search_knowledge"
                  ? Math.max(level, 2)
                  : name === "search_verified_memory"
                    ? Math.max(level, 1)
                    : level;
      return compactWorkspaceToolResultAtLevel(name, result, resultLevel);
    });
    const requestText = buildWorkspaceChatRewritePrompt({
      ...input.prompt,
      priorToolResults,
    });
    const messages = [
      { role: "system", content: input.systemMessage },
      { role: "user", content: requestText },
    ];
    const requestFraming = {
      model: input.model,
      max_tokens: outputTokenBudget,
      stream: true,
      stream_options: { include_usage: true },
      think: false,
    };
    const estimatedInputTokenUpperBound = input.countInputTokens
      ? await input.countInputTokens(messages, requestFraming)
      : estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
          messages,
          requestFraming,
        );
    const requestBodyBytes = serializedByteLength({
      ...requestFraming,
      messages,
    });
    const priorToolResultBytes = serializedByteLength(priorToolResults);
    const compactedToolResultCount = priorToolResults.filter(
      (result, index) =>
        serializedByteLength(result) !==
        serializedByteLength(input.priorToolResults[index]),
    ).length;
    if (
      estimatedInputTokenUpperBound <= inputTokenBudget &&
      estimatedInputTokenUpperBound +
        outputTokenBudget +
        input.limits.qwenReserveTokens <=
        input.limits.qwenContextWindowTokens &&
      requestBodyBytes <= input.limits.maxRequestBytes
    ) {
      return {
        requestText,
        estimatedInputTokenUpperBound,
        inputTokenBudget,
        outputTokenBudget,
        requestBodyBytes,
        priorToolResultBytes,
        compactedToolResultCount,
        tokenEstimateMethod: input.countInputTokens
          ? "vllm_tokenizer_count_with_margin"
          : "conservative_serialized_utf8_byte_upper_bound",
      };
    }
  }
  throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
}

export async function buildBudgetedWorkspaceChatRewriteReviewPrompt(input: {
  countInputTokens?: WorkspaceChatInputTokenCounter | undefined;
  originalPrompt: string;
  candidatePrompt: string;
  systemMessage: string;
  model: string;
  requestedOutputTokens: number;
  limits: CampusProviderLimits;
}): Promise<BudgetedWorkspaceChatPrompt> {
  const outputTokenBudget = Math.min(
    input.requestedOutputTokens,
    input.limits.qwenOutputTokenBudget,
    input.limits.qwenContextWindowTokens - input.limits.qwenReserveTokens - 1,
  );
  const inputTokenBudget = Math.min(
    input.limits.qwenInputTokenBudget,
    input.limits.qwenContextWindowTokens -
      outputTokenBudget -
      input.limits.qwenReserveTokens,
  );
  if (outputTokenBudget < 1 || inputTokenBudget < 1) {
    throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
  }

  const requestText = buildWorkspaceChatRewriteReviewPrompt({
    originalPrompt: input.originalPrompt,
    candidatePrompt: input.candidatePrompt,
  });
  const messages = [
    { role: "system", content: input.systemMessage },
    { role: "user", content: requestText },
  ];
  const requestFraming = {
    model: input.model,
    max_tokens: outputTokenBudget,
    stream: true,
    stream_options: { include_usage: true },
    think: false,
  };
  const estimatedInputTokenUpperBound = input.countInputTokens
    ? await input.countInputTokens(messages, requestFraming)
    : estimateCampusPromptTokenUpperBoundFromUtf8Bytes(
        messages,
        requestFraming,
      );
  const requestBodyBytes = serializedByteLength({
    ...requestFraming,
    messages,
  });
  if (
    estimatedInputTokenUpperBound <= inputTokenBudget &&
    estimatedInputTokenUpperBound +
      outputTokenBudget +
      input.limits.qwenReserveTokens <=
      input.limits.qwenContextWindowTokens &&
    requestBodyBytes <= input.limits.maxRequestBytes
  ) {
    return {
      requestText,
      estimatedInputTokenUpperBound,
      inputTokenBudget,
      outputTokenBudget,
      requestBodyBytes,
      priorToolResultBytes: 0,
      compactedToolResultCount: 0,
      tokenEstimateMethod: input.countInputTokens
        ? "vllm_tokenizer_count_with_margin"
        : "conservative_serialized_utf8_byte_upper_bound",
    };
  }
  throw new Error("WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED");
}

function compactMemoryResult(
  result: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  const memories = Array.isArray(result.memories) ? result.memories : [];
  if (level >= 4) {
    return {
      available: result.available === true,
      reason: boundedString(result.reason, 80),
      resultCount: finiteCount(result.resultCount),
      truncated: true,
      memoryContentOmitted: true,
      ...(memories.length > 0
        ? { guidance: boundedString(result.guidance, 240) }
        : {}),
    };
  }
  const taskLimit = [1_000, 600, 240, 80][Math.min(level, 3)] ?? 80;
  const candidateLimit = [800, 400, 160, 0][Math.min(level, 3)] ?? 0;
  const sourceVersionLimit = [8, 6, 3, 1][Math.min(level, 3)] ?? 1;
  const projectedMemories = memories.slice(0, 5).flatMap((value) => {
    const memory = asRecord(value);
    if (!memory) return [];
    const strategy = asRecord(memory.strategy) ?? {};
    const scope = asRecord(memory.scope) ?? {};
    const proof = asRecord(memory.proof) ?? {};
    const versions = Array.isArray(proof.sourceVersions)
      ? proof.sourceVersions
      : [];
    const task = boundedString(memory.task, taskLimit);
    const candidate = boundedString(strategy.candidatePrompt, candidateLimit);
    const truncated =
      memory.taskTruncated === true ||
      strategy.candidatePromptTruncated === true ||
      task !== memory.task ||
      (typeof strategy.candidatePrompt === "string" &&
        candidate !== strategy.candidatePrompt) ||
      versions.length > sourceVersionLimit;
    return [
      {
        memoryId: boundedString(memory.memoryId, 180),
        task,
        taskTruncated: truncated,
        strategy: {
          arm: boundedString(strategy.arm, 24),
          retrievalStrategy: boundedString(strategy.retrievalStrategy, 80),
          candidatePrompt: candidate || null,
          candidatePromptTruncated:
            strategy.candidatePromptTruncated === true ||
            (typeof strategy.candidatePrompt === "string" &&
              candidate !== strategy.candidatePrompt),
        },
        scope: {
          datasetName: boundedString(scope.datasetName, 160),
          datasetVersion: boundedString(scope.datasetVersion, 80),
          developmentCaseCount: finiteCount(scope.developmentCaseCount),
        },
        proof: {
          status: boundedString(proof.status, 64),
          acceptedDecisionSequence: finiteCount(proof.acceptedDecisionSequence),
          acceptedAt: boundedString(proof.acceptedAt, 40),
          evaluationMode: boundedString(proof.evaluationMode, 40),
          evaluationStatus: boundedString(proof.evaluationStatus, 40),
          runId: boundedString(proof.runId, 80),
          attemptId: boundedString(proof.attemptId, 80),
          completionSequence: finiteCount(proof.completionSequence),
          evaluationSequences: numberArray(proof.evaluationSequences, 8),
          manifestHash: boundedString(proof.manifestHash, 80) || null,
          sourceVersions: versions
            .slice(0, sourceVersionLimit)
            .flatMap((versionValue) => {
              const version = asRecord(versionValue);
              if (!version) return [];
              return [
                {
                  documentId: boundedString(version.documentId, 80),
                  documentVersionId: boundedString(
                    version.documentVersionId,
                    80,
                  ),
                  documentVersion: finiteCount(version.documentVersion),
                  checksum: boundedString(version.checksum, 80),
                },
              ];
            }),
          sourceVersionCount: versions.length,
          developmentEvidenceCount: finiteCount(proof.developmentEvidenceCount),
        },
      },
    ];
  });
  return {
    available: result.available === true,
    reason: boundedString(result.reason, 80) || null,
    resultCount: finiteCount(result.resultCount),
    truncated:
      result.truncated === true || projectedMemories.length < memories.length,
    ...(memories.length > 0
      ? { guidance: boundedString(result.guidance, 500) }
      : {}),
    memories: projectedMemories,
  };
}

function compactKnowledgeResult(
  result: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  const quoteLimit = [320, 160, 0, 0, 0][Math.min(level, 4)] ?? 0;
  const previewLimit = [640, 320, 100, 0, 0][Math.min(level, 4)] ?? 0;
  const projected = evidence.flatMap((value) => {
    const item = asRecord(value);
    if (!item) return [];
    const sourceName = boundedString(item.sourceName, 180);
    const sourceRef = boundedString(item.sourceRef, 240);
    const preview = boundedString(item.preview, previewLimit);
    const candidateQuote = boundedString(item.quote, quoteLimit);
    const quote =
      candidateQuote && preview.includes(candidateQuote) ? "" : candidateQuote;
    return [
      {
        evidenceId: boundedString(item.evidenceId, 80),
        chunkId: boundedString(item.chunkId, 80),
        sourceId: boundedString(item.sourceId, 80),
        sourceName,
        heading: boundedString(item.heading, 240) || null,
        headingTruncated:
          item.headingTruncated === true ||
          boundedString(item.heading, 240) !== item.heading,
        sourcePermission: boundedString(item.sourcePermission, 40),
        sourceNameTruncated:
          item.sourceNameTruncated === true || sourceName !== item.sourceName,
        sourceRef: sourceRef || null,
        sourceRefTruncated:
          item.sourceRefTruncated === true || sourceRef !== item.sourceRef,
        documentVersionId: boundedString(item.documentVersionId, 80),
        documentVersion: finiteCount(item.documentVersion),
        sourceChecksum: boundedString(item.sourceChecksum, 80),
        pageNumber:
          typeof item.pageNumber === "number" ? item.pageNumber : null,
        traceId: boundedString(item.traceId, 80),
        citation: boundedString(item.citation, 320),
        ...(quote ? { quote } : {}),
        quoteTruncated:
          item.quoteTruncated === true ||
          (typeof item.quote === "string" && quote !== item.quote),
        ...(preview ? { preview } : {}),
        previewTruncated:
          item.previewTruncated === true || preview !== item.preview,
      },
    ];
  });
  return {
    resultCount: finiteCount(result.resultCount),
    limit: finiteCount(result.limit),
    hasMore: typeof result.hasMore === "boolean" ? result.hasMore : null,
    truncated:
      result.truncated === true ||
      projected.length < evidence.length ||
      projected.some(
        (item) =>
          item.previewTruncated === true || item.quoteTruncated === true,
      ),
    strategy: boundedString(result.strategy, 32),
    fallbackReason: boundedString(result.fallbackReason, 120) || null,
    traceIds: stringArray(result.traceIds, 8),
    clipping: compactPrimitiveRecord(result.clipping),
    evidence: projected,
  };
}

function compactSourceResult(
  result: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  const textLimit = [8_192, 4_096, 2_000, 800, 0][Math.min(level, 4)] ?? 0;
  const text = boundedString(result.text, textLimit);
  const originalText = typeof result.text === "string" ? result.text : "";
  const clipped = text !== originalText;
  const candidateQuote = boundedString(result.quote, 320);
  const quote = text.includes(candidateQuote) ? "" : candidateQuote;
  const sourceName = boundedString(result.sourceName, 180);
  const sourceRef = boundedString(result.sourceRef, 240);
  const adjacent = asRecord(result.adjacent);
  const adjacentEvidence = asRecord(adjacent?.evidence);
  const adjacentPreviewLimit = [400, 200, 0, 0, 0][Math.min(level, 4)] ?? 0;
  const adjacentPreview = boundedString(
    adjacentEvidence?.preview,
    adjacentPreviewLimit,
  );
  return {
    available: result.available !== false,
    ...(typeof result.reason === "string"
      ? { reason: boundedString(result.reason, 120) }
      : {}),
    sourceId: boundedString(result.sourceId, 80),
    sourceName,
    sourcePermission: boundedString(result.sourcePermission, 40),
    sourceNameTruncated:
      result.sourceNameTruncated === true || sourceName !== result.sourceName,
    sourceRef: sourceRef || null,
    sourceRefTruncated:
      result.sourceRefTruncated === true || sourceRef !== result.sourceRef,
    chunkId: boundedString(result.chunkId, 80),
    heading: boundedString(result.heading, 240) || null,
    documentVersionId: boundedString(result.documentVersionId, 80),
    documentVersion: finiteCount(result.documentVersion),
    sourceChecksum: boundedString(result.sourceChecksum, 80),
    pageNumber:
      typeof result.pageNumber === "number" ? result.pageNumber : null,
    traceId: boundedString(result.traceId, 80),
    citation: boundedString(result.citation, 320),
    ...(quote ? { quote } : {}),
    ...(text ? { text } : {}),
    characterCount: finiteCount(result.characterCount),
    textBytes: finiteCount(result.textBytes),
    totalTextBytes: finiteCount(result.totalTextBytes ?? result.textBytes),
    returnedTextBytes: utf8ByteLength(text),
    ...(asRecord(result.window)
      ? { window: compactPrimitiveRecord(asRecord(result.window)!) }
      : {}),
    ...(typeof result.pageCursor === "string"
      ? { pageCursor: result.pageCursor }
      : {}),
    ...(typeof result.nextCursor === "string" || result.nextCursor === null
      ? { nextCursor: result.nextCursor }
      : {}),
    readAgainRequired:
      result.readAgainRequired === true ||
      (clipped && typeof result.pageCursor === "string"),
    promptTextTruncated: clipped,
    truncated: result.truncated === true,
    hasMore: typeof result.hasMore === "boolean" ? result.hasMore : null,
    ...(adjacent
      ? {
          adjacent: {
            direction: boundedString(adjacent.direction, 16),
            expanded: adjacent.expanded === true,
            ...(typeof adjacent.reason === "string"
              ? { reason: boundedString(adjacent.reason, 120) }
              : {}),
            ...(adjacentEvidence
              ? {
                  evidence: {
                    chunkId: boundedString(adjacentEvidence.chunkId, 80),
                    sourceId: boundedString(adjacentEvidence.sourceId, 80),
                    sourceName: boundedString(adjacentEvidence.sourceName, 180),
                    heading:
                      boundedString(adjacentEvidence.heading, 240) || null,
                    documentVersionId: boundedString(
                      adjacentEvidence.documentVersionId,
                      80,
                    ),
                    documentVersion: finiteCount(
                      adjacentEvidence.documentVersion,
                    ),
                    sourceChecksum: boundedString(
                      adjacentEvidence.sourceChecksum,
                      80,
                    ),
                    pageNumber:
                      typeof adjacentEvidence.pageNumber === "number"
                        ? adjacentEvidence.pageNumber
                        : null,
                    traceId: boundedString(adjacentEvidence.traceId, 80),
                    citation: boundedString(adjacentEvidence.citation, 320),
                    ...(adjacentPreview ? { preview: adjacentPreview } : {}),
                    previewTruncated:
                      adjacentEvidence.previewTruncated === true ||
                      adjacentPreview !== adjacentEvidence.preview,
                  },
                }
              : {}),
            ...(asRecord(adjacent.clipping)
              ? {
                  clipping: compactPrimitiveRecord(
                    asRecord(adjacent.clipping)!,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
}

function compactGraphResult(
  result: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  const quoteLimit = level >= 2 ? 0 : level === 1 ? 160 : 320;
  return {
    available: result.available === true,
    reason: boundedString(result.reason, 120) || null,
    resultCount: finiteCount(result.resultCount),
    pathCount: finiteCount(result.pathCount),
    evidenceCount: finiteCount(result.evidenceCount ?? evidence.length),
    snapshotId: boundedString(result.snapshotId, 80) || null,
    traceId: boundedString(result.traceId, 80) || null,
    entityIds: stringArray(result.entityIds, 30),
    assertionIds: stringArray(result.assertionIds, 60),
    paths: compactGeneric(result.paths ?? [], level),
    evidence: evidence.flatMap((value) => {
      const item = asRecord(value);
      if (!item) return [];
      return [
        {
          evidenceId: boundedString(item.evidenceId, 80),
          assertionId: boundedString(item.assertionId, 80),
          assertionVersionId: boundedString(item.assertionVersionId, 80),
          sourceId: boundedString(item.documentId ?? item.sourceId, 80),
          sourceName: boundedString(item.documentName ?? item.sourceName, 180),
          sourcePermission: boundedString(item.sourcePermission, 40),
          documentVersionId: boundedString(item.documentVersionId, 80),
          documentVersion: finiteCount(item.documentVersion),
          sourceChecksum: boundedString(item.sourceChecksum, 80),
          chunkId: boundedString(item.chunkId, 80),
          pageNumber:
            typeof item.pageNumber === "number" ? item.pageNumber : null,
          traceId: boundedString(item.traceId, 80),
          ...(quoteLimit > 0
            ? { quote: boundedString(item.quote, quoteLimit) }
            : {}),
        },
      ];
    }),
    truncated: result.truncated === true || level > 0,
  };
}

function compactGeneric(value: unknown, level: number, key = ""): unknown {
  if (typeof value === "string") {
    const limit = /(?:id|checksum|hash|version)$/iu.test(key)
      ? 160
      : /(?:quote|preview|text|context|task|prompt)$/iu.test(key)
        ? Math.max(0, [1_000, 500, 200, 80, 0][Math.min(level, 4)] ?? 0)
        : 240;
    return boundedString(value, limit);
  }
  if (Array.isArray(value)) {
    return value.map((item) => compactGeneric(item, level, key));
  }
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record).map(([childKey, child]) => [
      childKey,
      compactGeneric(child, level, childKey),
    ]),
  );
}

function compactPrimitiveRecord(
  value: unknown,
): Record<string, string | number | boolean | null> {
  const record = asRecord(value);
  if (!record) return {};
  return Object.fromEntries(
    Object.entries(record)
      .filter(
        ([, item]) =>
          item === null ||
          typeof item === "string" ||
          typeof item === "number" ||
          typeof item === "boolean",
      )
      .slice(0, 24)
      .map(([key, item]) => [
        boundedString(key, 80),
        typeof item === "string" ? boundedString(item, 120) : item,
      ]),
  ) as Record<string, string | number | boolean | null>;
}

function boundedString(value: unknown, maximumBytes: number): string {
  if (typeof value !== "string" || maximumBytes <= 0) return "";
  return clipWorkspaceText(value, maximumBytes).text;
}

function finiteCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function numberArray(value: unknown, maximum: number): number[] {
  return Array.isArray(value)
    ? value
        .filter(
          (item): item is number =>
            typeof item === "number" && Number.isSafeInteger(item) && item >= 0,
        )
        .slice(0, maximum)
    : [];
}

function stringArray(value: unknown, maximum: number): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .slice(0, maximum)
        .map((item) => boundedString(item, 100))
    : [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
