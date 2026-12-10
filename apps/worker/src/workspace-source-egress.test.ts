import { describe, expect, it, vi } from "vitest";

import type { WorkspaceSourceManifest } from "@promptlab/contracts";

import { assertWorkspaceSourceManifestCurrentForOptimizerEgress } from "./workspace-source-egress.ts";

const sourceId = "1ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const manifest: WorkspaceSourceManifest = {
  format: "promptlab-workspace-source-manifest-v1",
  sources: [
    {
      documentId: sourceId,
      documentVersionId: "2ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
      documentVersion: 1,
      checksum: "a".repeat(64),
      sourcePermission: "campus_indexer_allowed",
    },
  ],
};

describe("Workspace optimizer source egress guard", () => {
  it("allows a current frozen selected-source manifest", async () => {
    const isCurrent = vi.fn(async () => true);

    await expect(
      assertWorkspaceSourceManifestCurrentForOptimizerEgress({
        selectedSourceIds: [sourceId],
        sourceManifest: manifest,
        signal: new AbortController().signal,
        isCurrent,
      }),
    ).resolves.toBeUndefined();

    expect(isCurrent).toHaveBeenCalledExactlyOnceWith(manifest);
  });

  it.each([
    [
      "version ID",
      { documentVersionId: "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3" },
    ],
    ["version number", { documentVersion: 2 }],
    ["checksum", { checksum: "b".repeat(64) }],
    ["sharing permission", { sourcePermission: "local_only" }],
  ] as const)(
    "fails closed when the current source %s differs from the frozen manifest",
    async (_label, changedFields) => {
      const frozenSource = manifest.sources[0]!;
      const currentSource = { ...frozenSource, ...changedFields };
      const isCurrent = vi.fn(
        async (frozen: WorkspaceSourceManifest) =>
          JSON.stringify(frozen.sources) === JSON.stringify([currentSource]),
      );

      await expect(
        assertWorkspaceSourceManifestCurrentForOptimizerEgress({
          selectedSourceIds: [sourceId],
          sourceManifest: manifest,
          signal: new AbortController().signal,
          isCurrent,
        }),
      ).rejects.toThrow("WORKSPACE_SOURCE_MANIFEST_CHANGED");

      expect(isCurrent).toHaveBeenCalledExactlyOnceWith(manifest);
    },
  );

  it("preserves no-selected-source behavior without querying a source manifest", async () => {
    const isCurrent = vi.fn(async () => false);

    await expect(
      assertWorkspaceSourceManifestCurrentForOptimizerEgress({
        selectedSourceIds: [],
        sourceManifest: {
          format: "promptlab-workspace-source-manifest-v1",
          sources: [],
        },
        signal: new AbortController().signal,
        isCurrent,
      }),
    ).resolves.toBeUndefined();

    expect(isCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["nonempty", manifest],
  ] as const)(
    "fails closed for a %s manifest when no sources are selected",
    async (_label, sourceManifest) => {
      const isCurrent = vi.fn(async () => true);

      await expect(
        assertWorkspaceSourceManifestCurrentForOptimizerEgress({
          selectedSourceIds: [],
          sourceManifest,
          signal: new AbortController().signal,
          isCurrent,
        }),
      ).rejects.toThrow("WORKSPACE_SOURCE_MANIFEST_CHANGED");
      expect(isCurrent).not.toHaveBeenCalled();
    },
  );
});
