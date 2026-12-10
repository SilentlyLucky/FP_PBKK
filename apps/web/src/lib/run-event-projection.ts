/**
 * Browser projection of stored run events.
 *
 * The database keeps the complete audit payload. The browser only receives
 * what the UI renders: RAG/GraphRAG completions drop the full target input
 * and duplicated context packs (kept as hashes, sizes and counts), and prompt
 * optimization results drop the duplicated `caseResults` copy of `answers`.
 * Each workspace turn used to hold these payloads in React state, which grew
 * by hundreds of kilobytes per RAG answer and exhausted tab memory.
 */

export const BROWSER_EVIDENCE_ITEM_LIMIT = 12;
export const BROWSER_EVIDENCE_QUOTE_CHARS = 600;
export const BROWSER_TRACE_ID_LIMIT = 12;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars)} [dipotong]`;
}

function compactEvidenceList(value: unknown): {
  items: unknown[];
  omitted: number;
} {
  if (!Array.isArray(value)) return { items: [], omitted: 0 };
  const items = value.slice(0, BROWSER_EVIDENCE_ITEM_LIMIT).map((item) => {
    const evidence = record(item);
    if (!evidence) return item;
    const {
      chunkContent: _chunkContent,
      arithmeticCheckText: _check,
      ...rest
    } = evidence;
    return typeof rest.quote === "string"
      ? { ...rest, quote: clip(rest.quote, BROWSER_EVIDENCE_QUOTE_CHARS) }
      : rest;
  });
  return { items, omitted: Math.max(0, value.length - items.length) };
}

function stringArrayHead(value: unknown, limit: number): unknown {
  return Array.isArray(value) ? value.slice(0, limit) : value;
}

/** Summary that replaces the full target input artifact for the browser. */
export function summarizeTargetInputArtifact(
  value: unknown,
): Record<string, unknown> | null {
  const artifact = record(value);
  if (!artifact) return null;
  const packs = Array.isArray(artifact.evidencePacks)
    ? artifact.evidencePacks
    : [];
  return {
    format: artifact.format ?? null,
    requestedStrategy: artifact.requestedStrategy ?? null,
    strategyUsed: artifact.strategyUsed ?? null,
    retrievalReason: artifact.retrievalReason ?? null,
    fallbackReason: artifact.fallbackReason ?? null,
    evidenceStatus: artifact.evidenceStatus ?? null,
    evidenceTruncated: artifact.evidenceTruncated ?? null,
    targetInputBytes: artifact.targetInputBytes ?? null,
    targetInputHash: artifact.targetInputHash ?? null,
    sourceCount: Array.isArray(artifact.sourceIds)
      ? artifact.sourceIds.length
      : 0,
    evidencePackCount: packs.length,
    evidenceCount: packs.reduce(
      (sum: number, pack) =>
        sum +
        (Array.isArray(record(pack)?.evidence)
          ? (record(pack)!.evidence as unknown[]).length
          : 0),
      0,
    ),
    projected: "browser-summary-v1",
  };
}

function projectWorkspaceChat(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const chat = record(payload.workspaceChat);
  if (!chat) return payload;
  const retrieval = compactEvidenceList(chat.retrievalEvidence);
  const graph = compactEvidenceList(chat.graphEvidence);
  const projected: Record<string, unknown> = {
    ...chat,
    retrievalEvidence: retrieval.items,
    graphEvidence: graph.items,
    retrievalTraceIds: stringArrayHead(
      chat.retrievalTraceIds,
      BROWSER_TRACE_ID_LIMIT,
    ),
    graphTraceIds: stringArrayHead(chat.graphTraceIds, BROWSER_TRACE_ID_LIMIT),
  };
  if (retrieval.omitted) projected.retrievalEvidenceOmitted = retrieval.omitted;
  if (graph.omitted) projected.graphEvidenceOmitted = graph.omitted;
  if ("targetInputArtifact" in chat) {
    projected.targetInputArtifact = summarizeTargetInputArtifact(
      chat.targetInputArtifact,
    );
  }
  return { ...payload, workspaceChat: projected };
}

/** Removes per-answer duplicates; the UI reads `answers` (or caseResults when no answers exist). */
function projectRunSide(value: unknown): unknown {
  const side = record(value);
  if (!side) return value;
  const answers = Array.isArray(side.answers) ? side.answers : null;
  const { caseResults, ...rest } = side;
  const source = answers ?? (Array.isArray(caseResults) ? caseResults : null);
  if (!source) return side;
  const compact = source.map((item) => {
    const answer = record(item);
    if (!answer) return item;
    const {
      answer: duplicateAnswer,
      requestHash: _requestHash,
      contextHash: _contextHash,
      responseId: _responseId,
      ...kept
    } = answer;
    return typeof kept.text === "string"
      ? kept
      : { ...kept, text: duplicateAnswer ?? null };
  });
  return { ...rest, answers: compact };
}

function projectPromptOptimization(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const result = record(payload.result);
  if (!result) return payload;
  const projected: Record<string, unknown> = { ...result };
  if (result.baseline !== undefined)
    projected.baseline = projectRunSide(result.baseline);
  if (Array.isArray(result.candidates)) {
    projected.candidates = result.candidates.map(projectRunSide);
  }
  if (result.candidate !== undefined && result.candidate !== null) {
    projected.candidate = projectRunSide(result.candidate);
  }
  return { ...payload, result: projected };
}

/** Projects one stored event payload for transport to the browser. */
export function projectRunEventPayloadForBrowser(
  eventType: string,
  value: unknown,
): unknown {
  const payload = record(value);
  if (!payload || eventType !== "run.completed") return value;
  if (payload.mode === "workspace_chat") return projectWorkspaceChat(payload);
  if (payload.mode === "prompt_optimization")
    return projectPromptOptimization(payload);
  return payload;
}
