import { describe, expect, it } from "vitest";
import {
  codexFolderApprovalDecision,
  codexFolderApprovalPolicy,
  codexFolderSandboxPolicy,
} from "./folder-profile.ts";

const FOLDER = "/home/user/projects/notes";

describe("codexFolderSandboxPolicy", () => {
  it("is read-only with no network in read_only mode", () => {
    expect(codexFolderSandboxPolicy("read_only", FOLDER)).toEqual({
      type: "readOnly",
      networkAccess: false,
    });
  });

  it("allows writes only under the granted folder in ask and auto modes", () => {
    for (const mode of ["ask", "auto"] as const) {
      const policy = codexFolderSandboxPolicy(mode, FOLDER);
      expect(policy.type).toBe("workspaceWrite");
      expect(policy.networkAccess).toBe(false);
      expect(policy.writableRoots).toEqual([FOLDER]);
    }
  });

  it("refuses a relative folder path", () => {
    expect(() => codexFolderSandboxPolicy("auto", "notes")).toThrow();
  });
});

describe("codexFolderApprovalPolicy", () => {
  it("asks only in ask mode", () => {
    expect(codexFolderApprovalPolicy("ask")).toBe("on-request");
    expect(codexFolderApprovalPolicy("auto")).toBe("never");
    expect(codexFolderApprovalPolicy("read_only")).toBe("never");
  });
});

describe("codexFolderApprovalDecision", () => {
  const fileChange = "item/fileChange/requestApproval";
  const command = "item/commandExecution/requestApproval";

  it("accepts edit and command approvals only in auto mode", () => {
    expect(codexFolderApprovalDecision("auto", fileChange)).toBe("accept");
    expect(codexFolderApprovalDecision("auto", command)).toBe("accept");
  });

  it("declines approvals in ask and read_only modes until the UI exists", () => {
    expect(codexFolderApprovalDecision("ask", fileChange)).toBe("decline");
    expect(codexFolderApprovalDecision("read_only", command)).toBe("decline");
  });

  it("leaves unrelated server requests to the existing refusal", () => {
    expect(codexFolderApprovalDecision("auto", "item/tool/call")).toBeNull();
  });
});
