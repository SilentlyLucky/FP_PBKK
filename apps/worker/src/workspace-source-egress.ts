import type { WorkspaceSourceManifest } from "@promptlab/contracts";

import { assertRunActive } from "./run-guards.ts";

export async function assertWorkspaceSourceManifestCurrentForOptimizerEgress(input: {
  selectedSourceIds: readonly string[];
  sourceManifest: WorkspaceSourceManifest | null;
  signal: AbortSignal;
  isCurrent: (manifest: WorkspaceSourceManifest) => Promise<boolean>;
}): Promise<void> {
  assertRunActive(input.signal);
  const manifest = input.sourceManifest;
  if (!manifest) throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
  const selectedSourceIds = new Set(input.selectedSourceIds);
  const manifestSourceIds = new Set(
    manifest.sources.map((source) => source.documentId),
  );
  if (
    selectedSourceIds.size !== input.selectedSourceIds.length ||
    manifestSourceIds.size !== manifest.sources.length ||
    selectedSourceIds.size !== manifestSourceIds.size ||
    [...selectedSourceIds].some((sourceId) => !manifestSourceIds.has(sourceId))
  ) {
    throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
  }
  if (input.selectedSourceIds.length === 0) return;

  const current = await input.isCurrent(manifest);
  assertRunActive(input.signal);
  if (!current) throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
}
