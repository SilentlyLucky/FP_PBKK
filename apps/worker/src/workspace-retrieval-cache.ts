import { createHash } from "node:crypto";

import type { WorkspaceSourceManifest } from "@promptlab/contracts";

const encoder = new TextEncoder();

export interface WorkspaceRetrievalCacheKeyInput {
  runId: string;
  query: string;
  strategy: string;
  limit: number;
  selectedSourceIds: readonly string[];
  sourceManifest: WorkspaceSourceManifest;
}

export function workspaceRetrievalCacheKey(
  input: WorkspaceRetrievalCacheKeyInput,
): string {
  const selected = new Set(input.selectedSourceIds);
  const sources = input.sourceManifest.sources
    .filter((source) => selected.has(source.documentId))
    .map((source) => ({
      documentId: source.documentId,
      documentVersionId: source.documentVersionId,
      documentVersion: source.documentVersion,
      checksum: source.checksum,
      sourcePermission: source.sourcePermission,
    }))
    .sort((left, right) => left.documentId.localeCompare(right.documentId));
  const payload = JSON.stringify({
    runId: input.runId,
    query: input.query.normalize("NFKC").trim(),
    strategy: input.strategy,
    limit: input.limit,
    selectedSourceIds: [...selected].sort(),
    sources,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export interface WorkspaceRetrievalCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

interface CacheEntry {
  value: unknown;
  bytes: number;
}

/** Small insertion ordered LRU cache whose values are JSON observations only. */
export class WorkspaceRetrievalCache {
  private readonly entries = new Map<string, CacheEntry>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(options: WorkspaceRetrievalCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 4;
    this.maxBytes = options.maxBytes ?? 64 * 1024;
  }

  get(key: string): unknown | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.value);
  }

  set(key: string, value: unknown): void {
    let serialized: string;
    try {
      serialized = JSON.stringify(value ?? null);
    } catch {
      return;
    }
    const entryBytes = encoder.encode(serialized).byteLength;
    if (entryBytes > this.maxBytes) return;

    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.bytes -= existing.bytes;
    }
    this.entries.set(key, { value: structuredClone(value), bytes: entryBytes });
    this.bytes += entryBytes;

    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      this.bytes -= oldest?.bytes ?? 0;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytesStored(): number {
    return this.bytes;
  }
}
