// Agent loop for one granted local folder, in the same process that holds the
// grant. The model only chooses actions; every file access goes through the
// folder gateway, which enforces the grant scope, exclusions, and limits.
import type { WorkspaceEditApprovalMode } from "./workspace-edit-approval.ts";

export type FolderAgentAction =
  | { readonly action: "list"; readonly path: string }
  | { readonly action: "read"; readonly path: string }
  | { readonly action: "search"; readonly query: string }
  | {
      readonly action: "propose_patch";
      readonly path: string;
      readonly content: string;
    }
  | { readonly action: "finish"; readonly summary: string };

export interface FolderAgentGateway {
  list(grantId: string, relativePath?: string): Promise<unknown>;
  read(
    grantId: string,
    relativePath: string,
  ): Promise<{ content: string; contentHash: string }>;
  search(grantId: string, query: string): Promise<unknown>;
  proposePatch(
    grantId: string,
    relativePath: string,
    proposedContent: string,
    expectedBeforeHash?: string,
  ): Promise<{ patchId: string; path: string; status: string }>;
  approvePatch(
    grantId: string,
    patchId: string,
  ): Promise<{ patchId: string; status: string }>;
}

export type FolderAgentDecide = (
  transcript: readonly string[],
) => Promise<unknown>;

export interface FolderAgentStep {
  readonly action: FolderAgentAction["action"];
  readonly observation: string;
}

export interface FolderAgentResult {
  readonly status: "finished" | "step_limit" | "invalid_action";
  readonly summary: string;
  readonly steps: readonly FolderAgentStep[];
  readonly patches: readonly {
    readonly patchId: string;
    readonly path: string;
    readonly status: string;
  }[];
}

export class FolderAgentActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderAgentActionError";
  }
}

const ACTIONS = ["list", "read", "search", "propose_patch", "finish"] as const;

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new FolderAgentActionError(`field ${field} is invalid`);
  }
  return value;
}

// Accepts only the five known actions with their exact fields. Anything else
// is rejected so model output cannot add capabilities.
export function parseFolderAgentAction(raw: unknown): FolderAgentAction {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FolderAgentActionError("action must be an object");
  }
  const record = raw as Record<string, unknown>;
  const kind = record.action;
  if (
    typeof kind !== "string" ||
    !(ACTIONS as readonly string[]).includes(kind)
  ) {
    throw new FolderAgentActionError("unknown action");
  }
  const allowedKeys: Record<(typeof ACTIONS)[number], string[]> = {
    list: ["action", "path"],
    read: ["action", "path"],
    search: ["action", "query"],
    propose_patch: ["action", "path", "content"],
    finish: ["action", "summary"],
  };
  const extra = Object.keys(record).filter(
    (key) => !allowedKeys[kind as (typeof ACTIONS)[number]].includes(key),
  );
  if (extra.length > 0) {
    throw new FolderAgentActionError("action has unexpected fields");
  }
  switch (kind) {
    case "list":
      return {
        action: "list",
        path: typeof record.path === "string" ? record.path : "",
      };
    case "read":
      return { action: "read", path: requireString(record.path, "path", 1000) };
    case "search":
      return {
        action: "search",
        query: requireString(record.query, "query", 1000),
      };
    case "propose_patch":
      return {
        action: "propose_patch",
        path: requireString(record.path, "path", 1000),
        content: requireString(record.content, "content", 2_000_000),
      };
    default:
      return {
        action: "finish",
        summary: requireString(record.summary, "summary", 8000),
      };
  }
}

const OBSERVATION_LIMIT = 8000;

function bounded(text: string): string {
  return text.length > OBSERVATION_LIMIT
    ? text.slice(0, OBSERVATION_LIMIT) + "\n[truncated]"
    : text;
}

export async function runFolderAgent(input: {
  gateway: FolderAgentGateway;
  grantId: string;
  task: string;
  decide: FolderAgentDecide;
  approvalMode: WorkspaceEditApprovalMode;
  maxSteps?: number;
}): Promise<FolderAgentResult> {
  const maxSteps = input.maxSteps ?? 12;
  const transcript: string[] = [`TASK: ${input.task}`];
  const steps: FolderAgentStep[] = [];
  const patches: { patchId: string; path: string; status: string }[] = [];

  for (let index = 0; index < maxSteps; index += 1) {
    let action: FolderAgentAction;
    try {
      action = parseFolderAgentAction(await input.decide(transcript));
    } catch (error) {
      const message =
        error instanceof FolderAgentActionError
          ? error.message
          : "model output could not be used";
      return {
        status: "invalid_action",
        summary: message,
        steps,
        patches,
      };
    }

    if (action.action === "finish") {
      steps.push({ action: "finish", observation: action.summary });
      return {
        status: "finished",
        summary: action.summary,
        steps,
        patches,
      };
    }

    const observation = await runAction(input, action, patches);
    steps.push({ action: action.action, observation });
    transcript.push(
      `ACTION ${JSON.stringify(action)}\nRESULT ${bounded(observation)}`,
    );
  }

  return {
    status: "step_limit",
    summary: "The agent reached the step limit before finishing.",
    steps,
    patches,
  };
}

async function runAction(
  input: {
    gateway: FolderAgentGateway;
    grantId: string;
    approvalMode: WorkspaceEditApprovalMode;
  },
  action: Exclude<FolderAgentAction, { action: "finish" }>,
  patches: { patchId: string; path: string; status: string }[],
): Promise<string> {
  try {
    switch (action.action) {
      case "list":
        return JSON.stringify(
          await input.gateway.list(input.grantId, action.path),
        );
      case "read": {
        const file = await input.gateway.read(input.grantId, action.path);
        return file.content;
      }
      case "search":
        return JSON.stringify(
          await input.gateway.search(input.grantId, action.query),
        );
      case "propose_patch": {
        if (input.approvalMode === "read_only") {
          return "Edits are disabled for this folder (read_only mode).";
        }
        const patch = await input.gateway.proposePatch(
          input.grantId,
          action.path,
          action.content,
        );
        const recorded = { ...patch };
        if (input.approvalMode === "auto") {
          const applied = await input.gateway.approvePatch(
            input.grantId,
            patch.patchId,
          );
          recorded.status = applied.status;
        }
        patches.push(recorded);
        return `Patch ${recorded.patchId} for ${recorded.path}: ${recorded.status}`;
      }
    }
  } catch (error) {
    // Gateway errors are safe codes from LocalWorkspaceError; show them to
    // the model so it can try a different path or action.
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: unknown }).code)
        : "ACTION_FAILED";
    return `Action failed: ${code}`;
  }
  return "Unknown action.";
}
