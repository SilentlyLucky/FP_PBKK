import {
  AgentBudgetSchema,
  AgentToolCallSchema,
  GraphQueryBoundsSchema,
  type AgentBudget,
  type AgentBudgetInput,
  type AgentToolCall,
  type GraphQueryBounds,
} from "@promptlab/contracts";
import { z } from "zod";

export interface AgentScope {
  readonly projectId: string;
  readonly allowedSourceIds: ReadonlySet<string>;
  readonly allowedChunkIds: ReadonlySet<string>;
  readonly allowedHistoryMessageIds: ReadonlySet<string>;
  readonly developmentCaseIds: ReadonlySet<string>;
  readonly candidateIds: ReadonlySet<string>;
  readonly graphEntityIds: ReadonlySet<string>;
  readonly graphAssertionIds: ReadonlySet<string>;
}

export interface ToolContext {
  readonly scope: AgentScope;
  readonly signal: AbortSignal;
}

export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

const MAX_TOOL_OUTPUT_DEPTH = 16;
const MAX_TOOL_OUTPUT_ITEMS = 2_048;
const MAX_TOOL_OUTPUT_CONTAINER_ITEMS = 256;
const MAX_TOOL_OUTPUT_STRING_BYTES = MAX_TOOL_OUTPUT_BYTES;

export type ToolHandler<TName extends AgentToolCall["name"]> = (
  args: Extract<AgentToolCall, { name: TName }>["arguments"],
  context: ToolContext,
) => Promise<unknown>;

export type ToolHandlers = Partial<{
  [TName in AgentToolCall["name"]]: ToolHandler<TName>;
}>;

export class ToolExecutionError extends Error {
  constructor(
    readonly code:
      | "INVALID_TOOL_CALL"
      | "TOOL_BUDGET_EXCEEDED"
      | "TOOL_NOT_AVAILABLE"
      | "PROJECT_SCOPE_VIOLATION"
      | "HOLDOUT_ACCESS_DENIED"
      | "TOOL_OUTPUT_TOO_LARGE"
      | "TOOL_OUTPUT_INVALID"
      | "ABORTED",
    message: string,
  ) {
    super(message);
    this.name = "ToolExecutionError";
  }
}

export class AgentBudgetLedger {
  readonly limits: AgentBudget;
  private toolCalls = 0;
  private decisionTurns = 0;
  private candidates = 0;
  private revisions = 0;
  private readonly deadlineAt: number;

  constructor(budget: AgentBudgetInput = {}, now = Date.now()) {
    this.limits = AgentBudgetSchema.parse({
      maxDecisionTurns: budget.maxDecisionTurns,
      maxToolCalls: budget.maxToolCalls,
      maxCandidates: budget.maxCandidates,
      maxRevisions: budget.maxRevisions,
      maxDurationMs: budget.maxDurationMs,
      graph: budget.graph,
    });
    this.deadlineAt = now + this.limits.maxDurationMs;
  }

  get toolCallCount(): number {
    return this.toolCalls;
  }

  get decisionTurnCount(): number {
    return this.decisionTurns;
  }

  get candidateCount(): number {
    return this.candidates;
  }

  get revisionCount(): number {
    return this.revisions;
  }

  get remainingMs(): number {
    return Math.max(0, this.deadlineAt - Date.now());
  }

  beginDecisionTurn(now = Date.now()): void {
    this.assertTime(now);
    if (this.decisionTurns >= this.limits.maxDecisionTurns) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Decision-turn budget exhausted",
      );
    }
    this.decisionTurns += 1;
  }

  reserveToolCall(now = Date.now()): void {
    this.assertTime(now);
    if (this.toolCalls >= this.limits.maxToolCalls) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Tool-call budget exhausted",
      );
    }
    this.toolCalls += 1;
  }

  reserveCandidate(isRevision: boolean, now = Date.now()): void {
    this.assertTime(now);
    if (this.candidates >= this.limits.maxCandidates) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Candidate budget exhausted",
      );
    }
    if (isRevision && this.revisions >= this.limits.maxRevisions) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Revision budget exhausted",
      );
    }
    this.candidates += 1;
    if (isRevision) this.revisions += 1;
  }

  private assertTime(now: number): void {
    if (now >= this.deadlineAt) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Agent wall-clock budget exhausted",
      );
    }
  }
}

const safeIdArray = z.array(z.uuid());

export function clampGraphBounds(
  requested: Partial<GraphQueryBounds>,
  budget: GraphQueryBounds,
): GraphQueryBounds {
  const requestedBounds = GraphQueryBoundsSchema.parse({
    maxSeeds: requested.maxSeeds ?? budget.maxSeeds,
    maxHops: requested.maxHops ?? budget.maxHops,
    maxNeighborsPerExpansion:
      requested.maxNeighborsPerExpansion ?? budget.maxNeighborsPerExpansion,
    maxNodes: requested.maxNodes ?? budget.maxNodes,
    maxEdges: requested.maxEdges ?? budget.maxEdges,
    maxPaths: requested.maxPaths ?? budget.maxPaths,
    maxEstimatedContextTokens:
      requested.maxEstimatedContextTokens ?? budget.maxEstimatedContextTokens,
  });

  return {
    maxSeeds: Math.min(requestedBounds.maxSeeds, budget.maxSeeds),
    maxHops: Math.min(requestedBounds.maxHops, budget.maxHops),
    maxNeighborsPerExpansion: Math.min(
      requestedBounds.maxNeighborsPerExpansion,
      budget.maxNeighborsPerExpansion,
    ),
    maxNodes: Math.min(requestedBounds.maxNodes, budget.maxNodes),
    maxEdges: Math.min(requestedBounds.maxEdges, budget.maxEdges),
    maxPaths: Math.min(requestedBounds.maxPaths, budget.maxPaths),
    maxEstimatedContextTokens: Math.min(
      requestedBounds.maxEstimatedContextTokens,
      budget.maxEstimatedContextTokens,
    ),
  };
}

export function createToolExecutor(
  handlers: ToolHandlers,
  ledger: AgentBudgetLedger,
) {
  return {
    async execute(rawCall: unknown, context: ToolContext): Promise<unknown> {
      if (context.signal.aborted) {
        throw new ToolExecutionError("ABORTED", "Tool execution was canceled");
      }

      const parsed = AgentToolCallSchema.safeParse(rawCall);
      if (!parsed.success) {
        throw new ToolExecutionError(
          "INVALID_TOOL_CALL",
          "Tool call did not match its server schema",
        );
      }

      ledger.reserveToolCall();
      const output = dispatch(parsed.data, handlers, context, ledger).then(
        boundToolOutput,
      );
      return raceAbort(output, context.signal);
    },
  };
}

function raceAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      new ToolExecutionError("ABORTED", "Tool execution was canceled"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new ToolExecutionError("ABORTED", "Tool execution was canceled"));
    signal.addEventListener("abort", onAbort, { once: true });
    task
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function dispatch(
  call: AgentToolCall,
  handlers: ToolHandlers,
  context: ToolContext,
  ledger: AgentBudgetLedger,
): Promise<unknown> {
  const boundedCall = enforceScopeAndBounds(call, context.scope, ledger);

  const handler = handlers[boundedCall.name] as
    | ((
        args: AgentToolCall["arguments"],
        context: ToolContext,
      ) => Promise<unknown>)
    | undefined;

  if (!handler) {
    throw new ToolExecutionError(
      "TOOL_NOT_AVAILABLE",
      `Tool ${boundedCall.name} is not implemented`,
    );
  }

  return handler(boundedCall.arguments as AgentToolCall["arguments"], context);
}

function enforceScopeAndBounds(
  call: AgentToolCall,
  scope: AgentScope,
  ledger: AgentBudgetLedger,
): AgentToolCall {
  if (call.name === "analyze_history") {
    assertIdsInScope(call.arguments.messageIds, scope.allowedHistoryMessageIds);
  }
  if (call.name === "search_knowledge" && call.arguments.sourceIds) {
    assertIdsInScope(call.arguments.sourceIds, scope.allowedSourceIds);
  }
  if (call.name === "get_source") {
    assertIdsInScope([call.arguments.chunkId], scope.allowedChunkIds);
  }
  if (call.name === "evaluate_subset") {
    assertIdsInScope(
      call.arguments.developmentCaseIds,
      scope.developmentCaseIds,
    );
    assertIdsInScope([call.arguments.candidateId], scope.candidateIds);
  }
  if (call.name === "traverse_graph") {
    assertIdsInScope(call.arguments.seedEntityIds, scope.graphEntityIds);
    const bounds = clampGraphBounds(
      {
        maxSeeds: call.arguments.seedEntityIds.length,
        maxHops: call.arguments.maxHops,
        maxNeighborsPerExpansion: call.arguments.maxNeighborsPerExpansion,
        maxNodes: call.arguments.maxNodes,
        maxEdges: call.arguments.maxEdges,
        maxPaths: call.arguments.maxPaths,
        maxEstimatedContextTokens: call.arguments.maxEstimatedContextTokens,
      },
      ledger.limits.graph,
    );
    return {
      ...call,
      arguments: {
        ...call.arguments,
        maxHops: bounds.maxHops,
        maxNeighborsPerExpansion: bounds.maxNeighborsPerExpansion,
        maxNodes: bounds.maxNodes,
        maxEdges: bounds.maxEdges,
        maxPaths: bounds.maxPaths,
        maxEstimatedContextTokens: bounds.maxEstimatedContextTokens,
      },
    };
  }
  if (call.name === "search_graph_entities") {
    return {
      ...call,
      arguments: {
        ...call.arguments,
        limit: Math.min(call.arguments.limit, ledger.limits.graph.maxSeeds),
      },
    };
  }
  if (call.name === "search_verified_memory") {
    return {
      ...call,
      arguments: {
        ...call.arguments,
        limit: Math.min(call.arguments.limit, 5),
      },
    };
  }
  if (call.name === "get_graph_evidence") {
    assertIdsInScope(call.arguments.assertionIds, scope.graphAssertionIds);
    if (call.arguments.assertionIds.length > ledger.limits.graph.maxEdges) {
      throw new ToolExecutionError(
        "TOOL_BUDGET_EXCEEDED",
        "Graph evidence request exceeds the graph edge budget",
      );
    }
  }
  return call;
}

function assertIdsInScope(
  ids: readonly string[],
  allowed: ReadonlySet<string>,
): void {
  const parsedIds = safeIdArray.safeParse(ids);
  if (!parsedIds.success || ids.some((id) => !allowed.has(id))) {
    throw new ToolExecutionError(
      "PROJECT_SCOPE_VIOLATION",
      "Requested resource is outside server scope",
    );
  }
}

function boundToolOutput(value: unknown): unknown {
  let serializedBytes = 0;
  let visitedItems = 0;
  const ancestors = new WeakSet<object>();

  const addBytes = (bytes: number): void => {
    serializedBytes += bytes;
    if (serializedBytes > MAX_TOOL_OUTPUT_BYTES) {
      throw new ToolExecutionError(
        "TOOL_OUTPUT_TOO_LARGE",
        "Tool output exceeds the safe JSON byte limit",
      );
    }
  };

  const addJsonString = (text: string): void => {
    if (Buffer.byteLength(text, "utf8") > MAX_TOOL_OUTPUT_STRING_BYTES) {
      throw new ToolExecutionError(
        "TOOL_OUTPUT_TOO_LARGE",
        "Tool output contains a string above the safe byte limit",
      );
    }

    let bytes = 2;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code === 0x22 || code === 0x5c) {
        bytes += 2;
      } else if (code <= 0x1f) {
        bytes +=
          code === 0x08 ||
          code === 0x09 ||
          code === 0x0a ||
          code === 0x0c ||
          code === 0x0d
            ? 2
            : 6;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
        } else {
          bytes += 6;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        bytes += 6;
      } else if (code <= 0x7f) {
        bytes += 1;
      } else if (code <= 0x7ff) {
        bytes += 2;
      } else {
        bytes += 3;
      }

      if (serializedBytes + bytes > MAX_TOOL_OUTPUT_BYTES) {
        throw new ToolExecutionError(
          "TOOL_OUTPUT_TOO_LARGE",
          "Tool output exceeds the safe JSON byte limit",
        );
      }
    }
    addBytes(bytes);
  };

  const visit = (current: unknown, depth: number): unknown => {
    visitedItems += 1;
    if (visitedItems > MAX_TOOL_OUTPUT_ITEMS || depth > MAX_TOOL_OUTPUT_DEPTH) {
      throw new ToolExecutionError(
        "TOOL_OUTPUT_TOO_LARGE",
        "Tool output exceeds the safe traversal limit",
      );
    }

    if (current === null) {
      addBytes(4);
      return null;
    }
    if (typeof current === "string") {
      addJsonString(current);
      return current;
    }
    if (typeof current === "boolean") {
      addBytes(current ? 4 : 5);
      return current;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) {
        throw new ToolExecutionError(
          "TOOL_OUTPUT_INVALID",
          "Tool output contains a non-finite number",
        );
      }
      addBytes(String(current).length);
      return current;
    }
    if (typeof current !== "object") {
      throw new ToolExecutionError(
        "TOOL_OUTPUT_INVALID",
        "Tool output contains a value that cannot be represented as JSON",
      );
    }

    if (ancestors.has(current)) {
      throw new ToolExecutionError(
        "TOOL_OUTPUT_INVALID",
        "Tool output contains a cycle",
      );
    }

    ancestors.add(current);
    try {
      let dateTime: number | undefined;
      try {
        dateTime = Date.prototype.getTime.call(current as Date);
      } catch {
        // Non-Date objects continue through the normal JSON object checks.
      }
      if (dateTime !== undefined) {
        if (!Number.isFinite(dateTime)) {
          addBytes(4);
          return null;
        }
        const isoString = Date.prototype.toISOString.call(current as Date);
        addJsonString(isoString);
        return isoString;
      }

      if (Array.isArray(current)) {
        if (
          Object.getPrototypeOf(current) !== Array.prototype ||
          current.length > MAX_TOOL_OUTPUT_CONTAINER_ITEMS
        ) {
          throw new ToolExecutionError(
            "TOOL_OUTPUT_TOO_LARGE",
            "Tool output array exceeds the safe item limit",
          );
        }
        addBytes(1);
        const result: unknown[] = [];
        for (let index = 0; index < current.length; index += 1) {
          if (index > 0) addBytes(1);
          const descriptor = Object.getOwnPropertyDescriptor(
            current,
            String(index),
          );
          if (!descriptor) {
            addBytes(4);
            result.push(null);
            continue;
          }
          if (!("value" in descriptor)) {
            throw new ToolExecutionError(
              "TOOL_OUTPUT_INVALID",
              "Tool output contains an accessor property",
            );
          }
          result.push(visit(descriptor.value, depth + 1));
        }
        addBytes(1);
        return result;
      }

      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new ToolExecutionError(
          "TOOL_OUTPUT_INVALID",
          "Tool output must contain plain JSON objects",
        );
      }

      addBytes(1);
      const result: Record<string, unknown> = {};
      let propertyCount = 0;
      let serializedPropertyCount = 0;
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor?.enumerable) continue;
        propertyCount += 1;
        if (propertyCount > MAX_TOOL_OUTPUT_CONTAINER_ITEMS) {
          throw new ToolExecutionError(
            "TOOL_OUTPUT_TOO_LARGE",
            "Tool output object exceeds the safe item limit",
          );
        }
        if (!("value" in descriptor)) {
          throw new ToolExecutionError(
            "TOOL_OUTPUT_INVALID",
            "Tool output contains an accessor property",
          );
        }
        if (descriptor.value === undefined) continue;
        if (serializedPropertyCount > 0) addBytes(1);
        serializedPropertyCount += 1;
        addJsonString(key);
        addBytes(1);
        Object.defineProperty(result, key, {
          value: visit(descriptor.value, depth + 1),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      addBytes(1);
      return result;
    } finally {
      ancestors.delete(current);
    }
  };

  try {
    return visit(value, 0);
  } catch (error) {
    if (error instanceof ToolExecutionError) throw error;
    throw new ToolExecutionError(
      "TOOL_OUTPUT_INVALID",
      "Tool output could not be inspected as safe JSON",
    );
  }
}
