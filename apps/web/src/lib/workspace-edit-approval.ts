// Permission mode for agent edits inside a granted local folder, modeled on
// Codex/Claude Code permission modes:
//   read_only: no edits are proposed or applied (default when unknown value)
//   ask:       every proposed edit waits for explicit user approval
//   auto:      edits inside the granted folder are applied immediately
// The mode is read from server configuration only, never from the request.
export type WorkspaceEditApprovalMode = "read_only" | "ask" | "auto";

export const WORKSPACE_EDIT_APPROVAL_ENV =
  "PROMPTLAB_LOCAL_WORKSPACE_EDIT_APPROVAL";

export function workspaceEditApprovalMode(
  env: Record<string, string | undefined> = process.env,
): WorkspaceEditApprovalMode {
  const raw = env[WORKSPACE_EDIT_APPROVAL_ENV]?.trim();
  if (raw === undefined || raw === "") return "ask";
  if (raw === "ask" || raw === "auto") return raw;
  // Unknown values fail closed: no edits until the configuration is fixed.
  return "read_only";
}
