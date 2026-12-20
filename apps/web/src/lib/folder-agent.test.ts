import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createLocalWorkspaceService } from "../../../../packages/tools/src/local-workspace.ts";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseFolderAgentAction,
  runFolderAgent,
  type FolderAgentGateway,
} from "./folder-agent.ts";

const PROJECT = "project-1";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function folderWithNotes() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "folder-agent-"));
  dirs.push(dir);
  await writeFile(path.join(dir, "notes.md"), "old");
  const service = await createLocalWorkspaceService({
    allowedProjectRoots: [{ projectId: PROJECT, rootPath: dir }],
    enableWrites: true,
    allowedWriteProjectIds: [PROJECT],
  });
  const grant = service.issueWriteGrant(PROJECT);
  const gateway: FolderAgentGateway = {
    list: (grantId, rel) => service.list(grantId, rel),
    read: (grantId, rel) => service.read(grantId, rel),
    search: (grantId, query) => service.search(grantId, query),
    proposePatch: async (grantId, rel, content, hash) => {
      const patch = await service.proposePatch(grantId, rel, content, hash);
      return { patchId: patch.patchId, path: patch.path, status: patch.status };
    },
    approvePatch: async (grantId, patchId) => {
      const result = await service.approvePatch(grantId, patchId);
      return { patchId: result.patch.patchId, status: result.patch.status };
    },
  };
  return { dir, grantId: grant.grantId, gateway };
}

function scripted(responses: unknown[]) {
  let index = 0;
  return async () => {
    const next = responses[index];
    index += 1;
    if (next === undefined)
      return { action: "finish", summary: "out of script" };
    return next;
  };
}

describe("parseFolderAgentAction", () => {
  it("accepts the five known actions", () => {
    expect(parseFolderAgentAction({ action: "read", path: "a.md" })).toEqual({
      action: "read",
      path: "a.md",
    });
    expect(parseFolderAgentAction({ action: "finish", summary: "ok" })).toEqual(
      { action: "finish", summary: "ok" },
    );
  });

  it("rejects unknown actions and extra fields", () => {
    expect(() =>
      parseFolderAgentAction({ action: "delete", path: "a" }),
    ).toThrow();
    expect(() =>
      parseFolderAgentAction({ action: "read", path: "a", force: true }),
    ).toThrow();
    expect(() => parseFolderAgentAction("read a.md")).toThrow();
  });
});

describe("runFolderAgent on a real folder", () => {
  const edit = [
    { action: "read", path: "notes.md" },
    { action: "propose_patch", path: "notes.md", content: "new" },
    { action: "finish", summary: "done" },
  ];

  it("leaves the file unchanged in ask mode and records a pending patch", async () => {
    const { dir, grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "update notes",
      decide: scripted(edit),
      approvalMode: "ask",
    });
    expect(result.status).toBe("finished");
    expect(result.patches[0]?.status).toBe("proposed");
    expect(await readFile(path.join(dir, "notes.md"), "utf8")).toBe("old");
  });

  it("applies the edit in auto mode", async () => {
    const { dir, grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "update notes",
      decide: scripted(edit),
      approvalMode: "auto",
    });
    expect(result.patches[0]?.status).toBe("approved");
    expect(await readFile(path.join(dir, "notes.md"), "utf8")).toBe("new");
  });

  it("does not propose anything in read_only mode", async () => {
    const { dir, grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "update notes",
      decide: scripted(edit),
      approvalMode: "read_only",
    });
    expect(result.patches).toHaveLength(0);
    expect(result.steps[1]?.observation).toContain("read_only");
    expect(await readFile(path.join(dir, "notes.md"), "utf8")).toBe("old");
  });

  it("turns a path escape into an observation and keeps going", async () => {
    const { grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "read secrets",
      decide: scripted([
        { action: "read", path: "../../etc/passwd" },
        { action: "finish", summary: "could not read" },
      ]),
      approvalMode: "ask",
    });
    expect(result.status).toBe("finished");
    expect(result.steps[0]?.observation).toMatch(/^Action failed: /);
  });

  it("stops on invalid model output", async () => {
    const { grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "x",
      decide: scripted([{ action: "shell", command: "rm -rf /" }]),
      approvalMode: "ask",
    });
    expect(result.status).toBe("invalid_action");
  });

  it("stops at the step limit", async () => {
    const { grantId, gateway } = await folderWithNotes();
    const result = await runFolderAgent({
      gateway,
      grantId,
      task: "loop",
      decide: scripted(Array(10).fill({ action: "list", path: "" })),
      approvalMode: "ask",
      maxSteps: 3,
    });
    expect(result.status).toBe("step_limit");
    expect(result.steps).toHaveLength(3);
  });
});
