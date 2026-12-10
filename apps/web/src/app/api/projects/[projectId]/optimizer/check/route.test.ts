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

import { POST } from "./route.js";

const projectId = "11111111-1111-4111-8111-111111111111";

describe("optimizer connection check route", () => {
  beforeEach(() => {
    mocks.databaseOrUnavailable.mockReset().mockReturnValue({
      response: Response.json(
        { error: "DATABASE_UNAVAILABLE" },
        { status: 503 },
      ),
    });
  });

  it("blocks a cross-origin text/plain billable check before database access", async () => {
    const response = await POST(
      new Request(
        `http://192.168.1.40:3000/api/projects/${projectId}/optimizer/check`,
        {
          method: "POST",
          headers: {
            origin: "http://attacker.example",
            "sec-fetch-site": "cross-site",
            "content-type": "text/plain",
          },
          body: JSON.stringify({
            provider: "openai_api",
            model: "gpt-4.1-mini",
          }),
        },
      ),
      { params: Promise.resolve({ projectId }) },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "CROSS_ORIGIN_MUTATION_BLOCKED",
    });
    expect(mocks.databaseOrUnavailable).not.toHaveBeenCalled();
  });
});
