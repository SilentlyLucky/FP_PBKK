// Compact, bounded step trace for a workspace chat run. Each step says what the
// agent did (kind), which tool or phase ran (name), a short input and output
// summary, and whether it worked. Full text never goes here: values are cut,
// key counts are capped, and the number of steps is capped, so the trace stays
// small enough to read in a chat context.

export const WORKSPACE_CHAT_TRACE_MAX_STEPS = 24;
const MAX_VALUE_CHARACTERS = 80;
const MAX_KEYS = 6;

export type WorkspaceChatTraceKind =
  "retrieve" | "optimize" | "target" | "check" | "retry" | "other";

export type WorkspaceChatTraceStep = {
  step: number;
  kind: WorkspaceChatTraceKind;
  name: string;
  status: "started" | "ok" | "failed" | "decided";
  input?: Record<string, string | number | boolean | null>;
  output?: Record<string, string | number | boolean | null>;
};

const RETRIEVE_TOOLS = new Set([
  "search_knowledge",
  "search_verified_memory",
  "get_source",
  "search_graph",
  "search_graph_entities",
  "get_graph_evidence",
  "traverse_graph",
  "get_graph_status",
]);
const CHECK_TOOLS = new Set([
  "estimate_tokens",
  "inspect_capabilities",
  "validate_candidate",
  "evaluate_subset",
  "analyze_history",
]);

export function traceKindForTool(name: string): WorkspaceChatTraceKind {
  if (name === "call_codex_target") return "target";
  if (RETRIEVE_TOOLS.has(name)) return "retrieve";
  if (CHECK_TOOLS.has(name)) return "check";
  return "other";
}

function compactValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return null;
  return text.length > MAX_VALUE_CHARACTERS
    ? `${text.slice(0, MAX_VALUE_CHARACTERS - 1)}…`
    : text;
}

export function compactTraceRecord(
  value: unknown,
): Record<string, string | number | boolean | null> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>).slice(
    0,
    MAX_KEYS,
  );
  if (entries.length === 0) return undefined;
  return Object.fromEntries(
    entries.map(([key, item]) => [key, compactValue(item)]),
  );
}

// Turns one workspace chat event into a trace step, or null when the event is
// not part of the step trace (for example usage snapshots or candidates).
export function traceStepForEvent(
  eventType: string,
  payload: Record<string, unknown>,
  step: number,
): WorkspaceChatTraceStep | null {
  if (eventType === "tool.started" || eventType === "tool.completed") {
    const name = typeof payload.toolName === "string" ? payload.toolName : "";
    if (!name) return null;
    const kind = traceKindForTool(name);
    if (eventType === "tool.started") {
      const input = compactTraceRecord(payload.argumentsSummary);
      return {
        step,
        kind,
        name,
        status: "started",
        ...(input ? { input } : {}),
      };
    }
    const result = payload.resultSummary as
      { executionStatus?: unknown; status?: unknown } | undefined;
    const failed =
      result?.executionStatus === "failed" || result?.status === "failed";
    const output = compactTraceRecord(payload.resultSummary);
    return {
      step,
      kind,
      name,
      status: failed ? "failed" : "ok",
      ...(output ? { output } : {}),
    };
  }
  if (eventType === "agent.action") {
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    if (
      [
        "planning",
        "optimizer_decision",
        "senopati_decision",
        "optimizer_rewrite",
        "senopati_rewrite",
        "rewrite_review",
        "rewrite_validation",
        "chunk_optimization",
        "resource_planner",
        "graph_fallback",
        "knowledge_retrieval",
        "target_context_budget",
        "answering",
        "optimizer_fast_path",
        "clarification_required",
      ].includes(phase)
    ) {
      const output = compactTraceRecord(
        Object.fromEntries(
          [
            "decision",
            "strategyUsed",
            "fallbackReason",
            "evidenceCount",
            "evidenceTruncated",
          ]
            .filter((key) => payload[key] !== undefined)
            .map((key) => [key, payload[key]]),
        ),
      );
      return {
        step,
        kind: "other",
        name: phase,
        status: "decided",
        ...(output ? { output } : {}),
      };
    }
    if (phase === "optimization_decision") {
      const retry = payload.decision === "retry_invalid_format";
      return {
        step,
        kind: retry ? "retry" : "optimize",
        name: retry ? "optimizer_format_retry" : "optimizer_decision",
        status: retry ? "failed" : "decided",
        output: compactTraceRecord({
          decision: payload.decision,
          reason: payload.reason,
          detail: payload.detail,
          model: payload.model,
        }) as Record<string, string | number | boolean | null>,
      };
    }
    return null;
  }
  return null;
}

export function appendTraceStep(
  steps: WorkspaceChatTraceStep[],
  eventType: string,
  payload: Record<string, unknown>,
): void {
  const step = traceStepForEvent(eventType, payload, steps.length + 1);
  if (step) steps.push(step);
}

export function compactTrace(steps: readonly WorkspaceChatTraceStep[]): {
  steps: WorkspaceChatTraceStep[];
  omittedSteps: number;
} {
  const kept = steps.slice(0, WORKSPACE_CHAT_TRACE_MAX_STEPS);
  return { steps: kept, omittedSteps: steps.length - kept.length };
}
