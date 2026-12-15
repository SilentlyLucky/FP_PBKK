import { describe, expect, it } from "vitest";
import {
  WORKSPACE_EDIT_APPROVAL_ENV,
  workspaceEditApprovalMode,
} from "./workspace-edit-approval";

describe("workspaceEditApprovalMode", () => {
  it("defaults to ask when unset or blank", () => {
    expect(workspaceEditApprovalMode({})).toBe("ask");
    expect(
      workspaceEditApprovalMode({ [WORKSPACE_EDIT_APPROVAL_ENV]: "  " }),
    ).toBe("ask");
  });

  it("accepts ask and auto", () => {
    expect(
      workspaceEditApprovalMode({ [WORKSPACE_EDIT_APPROVAL_ENV]: "auto" }),
    ).toBe("auto");
    expect(
      workspaceEditApprovalMode({ [WORKSPACE_EDIT_APPROVAL_ENV]: "ask" }),
    ).toBe("ask");
  });

  it("fails closed to read_only for explicit read_only and unknown values", () => {
    expect(
      workspaceEditApprovalMode({ [WORKSPACE_EDIT_APPROVAL_ENV]: "read_only" }),
    ).toBe("read_only");
    expect(
      workspaceEditApprovalMode({ [WORKSPACE_EDIT_APPROVAL_ENV]: "yolo" }),
    ).toBe("read_only");
  });
});
