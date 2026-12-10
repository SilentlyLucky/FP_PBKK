import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  databaseOrUnavailable: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    databaseOrUnavailable: mocks.databaseOrUnavailable,
  };
});

import { PUT } from "./route.js";

const projectId = "11111111-1111-4111-8111-111111111111";

describe("optimizer settings mutation route", () => {
  beforeEach(() => {
    mocks.databaseOrUnavailable.mockReset().mockReturnValue({
      response: Response.json(
        { error: "DATABASE_UNAVAILABLE" },
        { status: 503 },
      ),
    });
  });

  it("blocks a cross-origin text/plain settings change before database access", async () => {
    const response = await PUT(
      new Request(`http://promptlab.lan/api/projects/${projectId}/optimizer`, {
        method: "PUT",
        headers: {
          origin: "http://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ provider: "openai_api", model: "gpt-4.1-mini" }),
      }),
      { params: Promise.resolve({ projectId }) },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "CROSS_ORIGIN_MUTATION_BLOCKED",
    });
    expect(mocks.databaseOrUnavailable).not.toHaveBeenCalled();
  });

  it("allows a same-origin update when Next normalizes request.url to localhost", async () => {
    const response = await PUT(
      new Request(`http://localhost:39417/api/projects/${projectId}/optimizer`, {
        method: "PUT",
        headers: {
          host: "127.0.0.1:39417",
          origin: "http://127.0.0.1:39417",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider: "openai_api", model: "gpt-4.1-mini" }),
      }),
      { params: Promise.resolve({ projectId }) },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "DATABASE_UNAVAILABLE" });
    expect(mocks.databaseOrUnavailable).toHaveBeenCalledOnce();
  });
});
