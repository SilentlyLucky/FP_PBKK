import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalWorkspaceRouteHandlers } from "./local-workspace-api.ts";
import { WORKSPACE_EDIT_APPROVAL_ENV } from "./workspace-edit-approval.ts";

const PROJECT_ID = "f3b16568-80c7-45f7-9f14-1bfda4fc23c8";
const GRANT_ID = "7d1f2b1e-6c1a-4b7e-9a7a-2f4d1c9e0a11";
const PATCH_ID = "a1b2c3d4-0000-4000-8000-000000000001";

function localRequest(url: string, body: unknown) {
  return new Request("http://localhost:3000" + url, {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function fakeRuntime() {
  const calls = { propose: 0, approve: 0 };
  const patch = {
    patchId: PATCH_ID,
    path: "notes.md",
    status: "proposed",
  };
  const gateway = {
    isProjectConfigured: () => true,
    proposePatch: async () => {
      calls.propose += 1;
      return patch;
    },
    approvePatch: async () => {
      calls.approve += 1;
      return { ...patch, status: "approved" };
    },
  };
  const runtime = { kind: "available" as const, gateway: gateway as never };
  return { calls, getRuntime: async () => runtime as never };
}

const proposeBody = {
  path: "notes.md",
  content: "isi baru",
  source: "user_editor",
};

describe("workspace edit approval on the propose route", () => {
  const previous = process.env[WORKSPACE_EDIT_APPROVAL_ENV];

  beforeEach(() => {
    delete process.env[WORKSPACE_EDIT_APPROVAL_ENV];
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[WORKSPACE_EDIT_APPROVAL_ENV];
    else process.env[WORKSPACE_EDIT_APPROVAL_ENV] = previous;
  });

  it("refuses to propose anything in read_only mode", async () => {
    process.env[WORKSPACE_EDIT_APPROVAL_ENV] = "read_only";
    const { calls, getRuntime } = fakeRuntime();
    const handlers = createLocalWorkspaceRouteHandlers({ getRuntime });
    const response = await handlers.proposePatch(
      localRequest(
        `/api/projects/${PROJECT_ID}/workspace/grants/${GRANT_ID}/patches`,
        proposeBody,
      ),
      PROJECT_ID,
      GRANT_ID,
    );
    expect(response.status).not.toBe(201);
    expect(calls).toEqual({ propose: 0, approve: 0 });
  });

  it("leaves the patch pending in ask mode", async () => {
    process.env[WORKSPACE_EDIT_APPROVAL_ENV] = "ask";
    const { calls, getRuntime } = fakeRuntime();
    const handlers = createLocalWorkspaceRouteHandlers({ getRuntime });
    const response = await handlers.proposePatch(
      localRequest(
        `/api/projects/${PROJECT_ID}/workspace/grants/${GRANT_ID}/patches`,
        proposeBody,
      ),
      PROJECT_ID,
      GRANT_ID,
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      patchId: PATCH_ID,
      status: "proposed",
    });
    expect(calls).toEqual({ propose: 1, approve: 0 });
  });

  it("applies the patch at once in auto mode", async () => {
    process.env[WORKSPACE_EDIT_APPROVAL_ENV] = "auto";
    const { calls, getRuntime } = fakeRuntime();
    const handlers = createLocalWorkspaceRouteHandlers({ getRuntime });
    const response = await handlers.proposePatch(
      localRequest(
        `/api/projects/${PROJECT_ID}/workspace/grants/${GRANT_ID}/patches`,
        proposeBody,
      ),
      PROJECT_ID,
      GRANT_ID,
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      patchId: PATCH_ID,
      status: "approved",
    });
    expect(calls).toEqual({ propose: 1, approve: 1 });
  });
});
