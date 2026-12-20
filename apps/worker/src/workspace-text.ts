const utf8 = new TextEncoder();

/** UTF-8 byte length, used for evidence and context budgets. */
export function utf8ByteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

/** Clips only optional tool content, preserves code points, and marks the cut. */
export function clipWorkspaceText(
  value: string,
  maximumBytes: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = utf8ByteLength(value);
  if (originalBytes <= maximumBytes) {
    return { text: value, truncated: false, originalBytes };
  }
  const marker = " …[truncated]";
  const markerBytes = utf8ByteLength(marker);
  const prefixBudget = Math.max(0, maximumBytes - markerBytes);
  let text = "";
  let bytes = 0;
  for (const codePoint of value) {
    const codePointBytes = utf8ByteLength(codePoint);
    if (bytes + codePointBytes > prefixBudget) break;
    text += codePoint;
    bytes += codePointBytes;
  }
  const marked = maximumBytes >= markerBytes ? `${text}${marker}` : text;
  return { text: marked, truncated: true, originalBytes };
}
