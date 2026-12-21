import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  replaceKnowledgeSource: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    databaseOrUnavailable: () => ({ db: mocks.db }),
  };
});

vi.mock("@promptlab/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@promptlab/db")>();
  return {
    ...actual,
    replaceKnowledgeSource: mocks.replaceKnowledgeSource,
  };
});

import { PUT } from "./route.js";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const rawBytes = new TextEncoder().encode("updated raw source content");

describe("knowledge source replacement upload", () => {
  beforeEach(() => {
    mocks.db = {};
    mocks.replaceKnowledgeSource.mockReset().mockResolvedValue({
      id: sourceId,
      version: 2,
    });
  });

  it("passes the original bytes to the database transaction", async () => {
    const form = new FormData();
    const fileBytes = new ArrayBuffer(rawBytes.byteLength);
    new Uint8Array(fileBytes).set(rawBytes);
    form.set("sourceKind", "upload");
    form.set("permission", "local_only");
    form.set(
      "file",
      new File([fileBytes], "updated.md", { type: "text/markdown" }),
    );

    const response = await PUT(
      new Request(
        `http://localhost/api/projects/${projectId}/knowledge/sources/${sourceId}`,
        { method: "PUT", body: form },
      ),
      { params: Promise.resolve({ projectId, sourceId }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.replaceKnowledgeSource).toHaveBeenCalledWith(
      mocks.db,
      expect.objectContaining({
        projectId,
        sourceId,
        displayName: "updated.md",
        content: "updated raw source content",
        permission: "local_only",
        rawBytes,
      }),
    );
    expect(await response.json()).toEqual({
      source: { id: sourceId, version: 2 },
    });
  });
});
