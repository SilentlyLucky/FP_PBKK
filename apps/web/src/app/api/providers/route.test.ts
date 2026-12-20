import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyTarget: vi.fn(),
  verifyPlanner: vi.fn(),
  saved: [] as unknown[],
  projectRows: [{ id: "project-1" }] as Array<{ id: string }>,
}));

vi.mock("@/lib/api", () => ({
  databaseOrUnavailable: () => ({ db: createDatabase() }),
}));

vi.mock("@/lib/server/optimizer-settings", () => ({
  optimizerSettingsPayload: vi.fn(async () => ({
    selection: { provider: "vllm_local", model: "Qwen/Qwen3.5-9B" },
  })),
}));

vi.mock("@/lib/server/optimizer-verify", () => ({
  verifyOptimizerConnectionNow: mocks.verifyPlanner,
}));

vi.mock("@promptlab/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@promptlab/providers")>();
  return {
    ...actual,
    vllmTargetModels: () => [{ id: "Qwen/Qwen3.5-9B" }],
    createVllmTarget: () => ({ verify: mocks.verifyTarget }),
  };
});

function chain(result: unknown) {
  const query: Record<string, unknown> = {};
  for (const name of ["from", "where", "limit"])
    query[name] = () => Object.assign(Promise.resolve(result), query);
  return Object.assign(Promise.resolve(result), query);
}

function createDatabase() {
  return {
    select: (fields: Record<string, unknown>) =>
      "connectionStatus" in fields ? chain([]) : chain(mocks.projectRows),
    transaction: async (run: (tx: unknown) => Promise<void>) =>
      run({
        select: () => chain([]),
        insert: () => ({
          values: async (value: unknown) => {
            mocks.saved.push(value);
          },
        }),
        update: () => ({ set: () => ({ where: async () => undefined }) }),
      }),
  };
}

function post(body: unknown) {
  return new Request("http://127.0.0.1:3000/api/providers", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify(body),
  });
}

describe("Senopati provider route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saved.length = 0;
    mocks.projectRows = [{ id: "project-1" }];
    mocks.verifyTarget.mockResolvedValue({
      checkedAt: new Date("2026-12-21T00:00:00Z"),
      responseModel: "Qwen/Qwen3.5-9B",
      snapshot: { verification: { status: "verified" } },
    });
    mocks.verifyPlanner.mockResolvedValue({
      ok: true,
      checkedAt: new Date(),
      responseModel: "Qwen/Qwen3.5-9B",
    });
  });

  it("reports only Senopati", async () => {
    const { GET } = await import("./route");
    const response = await GET(
      new Request("http://127.0.0.1:3000/api/providers?projectId=project-1"),
    );
    const body = await response.json();
    expect(body.mainTargetProvider).toBe("vllm_local");
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]).toMatchObject({
      provider: "vllm_local",
      role: "target",
      status: "configured_unverified",
    });
    expect(body).not.toHaveProperty("codexModels");
    expect(body).not.toHaveProperty("claudeModels");
  });

  it("verifies the answer role and the planner role with one action", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      post({
        action: "vllm-target-verify",
        projectId: "project-1",
        model: "Qwen/Qwen3.5-9B",
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).outcome).toBe("verified");
    expect(mocks.verifyTarget).toHaveBeenCalledTimes(1);
    expect(mocks.verifyPlanner).toHaveBeenCalledWith(
      expect.anything(),
      "project-1",
      "vllm_local",
      "Qwen/Qwen3.5-9B",
    );
    expect(mocks.saved).toHaveLength(1);
  });

  it("reports a planner failure instead of claiming Senopati is ready", async () => {
    mocks.verifyPlanner.mockResolvedValue({
      ok: false,
      checkedAt: new Date(),
      reason: "request_failed",
    });
    const { POST } = await import("./route");
    const response = await POST(
      post({
        action: "vllm-target-verify",
        projectId: "project-1",
        model: "Qwen/Qwen3.5-9B",
      }),
    );
    expect(response.status).toBe(502);
    expect((await response.json()).outcome).toBe("verification_failed");
  });

  it.each([
    "codex-login-start",
    "claude-target-verify",
    "campus-capability-campaign",
  ])("rejects the removed action %s", async (action) => {
    const { POST } = await import("./route");
    const response = await POST(post({ action }));
    expect(response.status).toBe(410);
    expect(mocks.verifyTarget).not.toHaveBeenCalled();
  });

  it("blocks cross-origin verification", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      new Request("http://127.0.0.1:3000/api/providers", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://example.invalid",
        },
        body: JSON.stringify({
          action: "vllm-target-verify",
          projectId: "project-1",
          model: "Qwen/Qwen3.5-9B",
        }),
      }),
    );
    expect(response.status).toBe(403);
    expect(mocks.verifyTarget).not.toHaveBeenCalled();
  });
});
