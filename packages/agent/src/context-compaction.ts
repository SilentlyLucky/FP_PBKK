/**
 * Context helpers for planner/optimizer requests.
 *
 * Follows the published guidance from Anthropic ("Effective context
 * engineering for AI agents", "Writing effective tools for agents") and
 * OpenAI (Agents SDK session trimming, bounded tool output):
 * - clear raw tool results that are no longer the newest observation and keep
 *   a small stub with counts and reference IDs so the model can re-fetch,
 * - truncate long text keeping both the beginning and the end with an explicit
 *   marker instead of silently cutting it,
 * - send references (chunk IDs) and short previews, letting the agent pull the
 *   full text just in time through get_source.
 */

const encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

export function serializedBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value ?? null));
}

/** Keeps the head and tail of a long text and marks the omitted middle. */
export function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  const marker = `\n[...${omitted} karakter tidak ditampilkan...]\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(budget * 0.7);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

/**
 * Recursively clips long strings and long arrays. Numbers, booleans, IDs and
 * object keys are kept so the structure stays machine-readable.
 */
export function compactJsonValue(
  value: unknown,
  limits: { maxStringChars: number; maxArrayItems: number },
  depth = 0,
): unknown {
  if (typeof value === "string")
    return clipMiddle(value, limits.maxStringChars);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[nested value omitted]";
  if (Array.isArray(value)) {
    const items = value
      .slice(0, limits.maxArrayItems)
      .map((item) => compactJsonValue(item, limits, depth + 1));
    if (value.length > limits.maxArrayItems) {
      items.push(
        `[${value.length - limits.maxArrayItems} item lain tidak ditampilkan]`,
      );
    }
    return items;
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = compactJsonValue(item, limits, depth + 1);
  }
  return output;
}

const COMPACTION_LEVELS = [
  { maxStringChars: 6_000, maxArrayItems: 40 },
  { maxStringChars: 2_000, maxArrayItems: 20 },
  { maxStringChars: 600, maxArrayItems: 10 },
  { maxStringChars: 160, maxArrayItems: 5 },
] as const;

/** Returns the least-compacted projection that fits, or null when none does. */
export function compactJsonToBytes(
  value: unknown,
  maxBytes: number,
): unknown | null {
  if (serializedBytes(value) <= maxBytes) return value;
  for (const limits of COMPACTION_LEVELS) {
    const candidate = compactJsonValue(value, limits);
    if (serializedBytes(candidate) <= maxBytes) return candidate;
  }
  return null;
}

const REFERENCE_KEYS = new Set([
  "chunkId",
  "chunkIds",
  "entityIds",
  "assertionIds",
  "assertionVersionIds",
  "sourceId",
  "sourceIds",
  "evidenceId",
  "snapshotId",
  "candidateId",
]);

/** Collects ID fields so a cleared tool result can still be followed up. */
export function collectReferenceIds(value: unknown, limit = 30): string[] {
  const found = new Set<string>();
  const visit = (item: unknown, depth: number): void => {
    if (found.size >= limit || depth > 6 || item === null) return;
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry, depth + 1);
      return;
    }
    if (typeof item !== "object") return;
    for (const [key, entry] of Object.entries(item)) {
      if (REFERENCE_KEYS.has(key)) {
        const values = Array.isArray(entry) ? entry : [entry];
        for (const id of values) {
          if (
            typeof id === "string" &&
            id.length <= 120 &&
            found.size < limit
          ) {
            found.add(id);
          }
        }
      } else {
        visit(entry, depth + 1);
      }
    }
  };
  visit(value, 0);
  return [...found];
}

export function clearedToolResultStub(
  toolName: string,
  summary: Record<string, unknown>,
  original: unknown,
): Record<string, unknown> {
  const referenceIds = collectReferenceIds(original);
  return {
    cleared: true,
    toolName,
    note: "Hasil lama dibersihkan dari konteks. Panggil tool lagi bila isinya masih diperlukan.",
    summary,
    ...(referenceIds.length ? { referenceIds } : {}),
  };
}
