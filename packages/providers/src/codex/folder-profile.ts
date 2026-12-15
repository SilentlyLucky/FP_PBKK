// Separate Codex policy for agent edits inside one granted folder. It does not
// change the locked answer-only target policy in app-server.ts. The sandbox
// field names follow the pinned Codex protocol (CODEX_CLI_VERSION) and must be
// confirmed against that version before a live run.
import * as path from "node:path";

export type CodexFolderEditMode = "read_only" | "ask" | "auto";

export interface CodexFolderSandboxPolicy {
  readonly type: "readOnly" | "workspaceWrite";
  readonly networkAccess: false;
  readonly writableRoots?: readonly string[];
  readonly excludeTmpdirEnvVar?: true;
  readonly excludeSlashTmp?: true;
}

export function codexFolderSandboxPolicy(
  mode: CodexFolderEditMode,
  folderPath: string,
): CodexFolderSandboxPolicy {
  if (!path.isAbsolute(folderPath)) {
    throw new Error("folder profile requires an absolute folder path");
  }
  if (mode === "read_only") {
    return { type: "readOnly", networkAccess: false };
  }
  return {
    type: "workspaceWrite",
    networkAccess: false,
    writableRoots: [path.resolve(folderPath)],
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  };
}

export function codexFolderApprovalPolicy(
  mode: CodexFolderEditMode,
): "never" | "on-request" {
  return mode === "ask" ? "on-request" : "never";
}

// Decision for Codex's own approval requests. `ask` declines for now, because
// the per-edit approval UI is not built yet; it never silently accepts.
export function codexFolderApprovalDecision(
  mode: CodexFolderEditMode,
  method: string,
): "accept" | "decline" | null {
  const isApproval =
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval";
  if (!isApproval) return null;
  return mode === "auto" ? "accept" : "decline";
}
