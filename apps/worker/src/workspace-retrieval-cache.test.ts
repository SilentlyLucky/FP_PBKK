import { describe, expect, it } from "vitest";

import type { WorkspaceSourceManifest } from "@promptlab/contracts";

import {
  WorkspaceRetrievalCache,
  workspaceRetrievalCacheKey,
} from "./workspace-retrieval-cache.ts";

const manifest: WorkspaceSourceManifest = {
  format: "promptlab-workspace-source-manifest-v1",
  sources: [
    {
      documentId: "source-1",
      documentVersionId: "version-1",
      documentVersion: 1,
      checksum: "a".repeat(64),
      sourcePermission: "campus_indexer_allowed",
    },
  ],
};

function cacheKey(
  overrides: Partial<Parameters<typeof workspaceRetrievalCacheKey>[0]> = {},
) {
  return workspaceRetrievalCacheKey({
    runId: "run-1",
    query: "What changed?",
    strategy: "hybrid",
    limit: 5,
    selectedSourceIds: ["source-1"],
    sourceManifest: manifest,
    ...overrides,
  });
}

describe("Workspace retrieval cache", () => {
  it("keys observations by query, strategy, source selection, version, checksum, and permission", () => {
    const baseline = cacheKey();
    const changedManifest: WorkspaceSourceManifest = {
      ...manifest,
      sources: [
        {
          ...manifest.sources[0]!,
          documentVersionId: "version-2",
          documentVersion: 2,
          checksum: "b".repeat(64),
        },
      ],
    };
    const localOnlyManifest = {
      ...manifest,
      sources: [{ ...manifest.sources[0]!, sourcePermission: "local_only" }],
    } as unknown as WorkspaceSourceManifest;

    expect(cacheKey({ query: "What changed?" })).toBe(baseline);
    expect(cacheKey({ query: "different query" })).not.toBe(baseline);
    expect(cacheKey({ strategy: "lexical" })).not.toBe(baseline);
    expect(cacheKey({ limit: 10 })).not.toBe(baseline);
    expect(cacheKey({ selectedSourceIds: [] })).not.toBe(baseline);
    expect(cacheKey({ sourceManifest: changedManifest })).not.toBe(baseline);
    expect(cacheKey({ sourceManifest: localOnlyManifest })).not.toBe(baseline);
    expect(cacheKey({ runId: "run-2" })).not.toBe(baseline);
  });

  it("clones values, evicts least recently used entries, and enforces byte bounds", () => {
    const cache = new WorkspaceRetrievalCache({ maxEntries: 2, maxBytes: 40 });
    cache.set("a", { text: "small-a" });
    cache.set("b", { text: "small-b" });
    expect(cache.get("a")).toEqual({ text: "small-a" });

    cache.set("c", { text: "small-c" });
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toEqual({ text: "small-a" });

    const returned = cache.get("a") as { text: string };
    returned.text = "mutated";
    expect(cache.get("a")).toEqual({ text: "small-a" });
    expect(cache.size).toBeLessThanOrEqual(2);
    expect(cache.bytesStored).toBeLessThanOrEqual(40);

    cache.set("large", { text: "x".repeat(100) });
    expect(cache.get("large")).toBeUndefined();
  });
});
