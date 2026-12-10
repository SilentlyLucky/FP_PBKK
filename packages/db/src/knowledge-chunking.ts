import { Buffer } from "node:buffer";

/**
 * Chunk sizes are UTF-8 byte ceilings, not tokenizer measurements. Generic
 * overlap is zero; table headers and code-fence wrappers repeat only when a
 * structural block must be split.
 */
export const KNOWLEDGE_CHUNKING_POLICY = {
  version: "structure-aware-utf8-v2",
  budgetUnit: "utf8_bytes",
  maxChunkBytes: 3_600,
  genericOverlapBytes: 0,
  tableContinuationHeader: "repeated",
  oversizedCodeFence: "fence-wrapped-parts",
  accurateTokenizerAvailable: false,
} as const;

export interface KnowledgeTextChunk {
  ordinal: number;
  content: string;
  /** Heading path plus source line/split provenance; maximum 500 characters. */
  heading: string | null;
  pageNumber?: number | null;
}

interface SourceLine {
  text: string;
  number: number;
}

interface StructuralBlock {
  kind: "paragraph" | "code" | "table";
  prefix: string;
  content: string;
  headingPath: string;
  startLine: number;
  contentStartLine: number;
  endLine: number;
}

interface ChunkAccumulator {
  parts: string[];
  bytes: number;
  headingPath: string;
  startLine: number;
  endLine: number;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function sourceLines(value: string, firstLine = 1): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  let number = firstLine;
  while (start < value.length) {
    let end = start;
    while (end < value.length && value[end] !== "\n" && value[end] !== "\r") {
      end += 1;
    }
    if (end < value.length) {
      if (value[end] === "\r" && value[end + 1] === "\n") end += 2;
      else end += 1;
    }
    lines.push({ text: value.slice(start, end), number });
    start = end;
    number += 1;
  }
  return lines;
}

function lineBody(line: string): string {
  return line.replace(/(?:\r\n|\n|\r)$/u, "");
}

function headingMatch(line: string): { level: number; title: string } | null {
  const match = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r\n|\n|\r)?$/u.exec(
    line,
  );
  return match?.[1] && match[2]
    ? { level: match[1].length, title: match[2].trim() }
    : null;
}

function openingFence(line: string): { marker: string; character: string } | null {
  const marker = /^ {0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
  return marker ? { marker, character: marker[0]! } : null;
}

function closesFence(line: string, character: string, length: number): boolean {
  const marker = /^ {0,3}(\x60+|~+)[ \t]*(?:\r\n|\n|\r)?$/u.exec(line)?.[1];
  return Boolean(marker && marker[0] === character && marker.length >= length);
}

function isTableRow(line: string): boolean {
  return lineBody(line).split("|").length >= 2;
}

function isTableSeparator(line: string): boolean {
  const body = lineBody(line).trim().replace(/^\|/u, "").replace(/\|$/u, "");
  const cells = body.split("|").map((cell) => cell.trim());
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/u.test(cell))
  );
}

function hasTableHeader(lines: readonly SourceLine[], index: number): boolean {
  return (
    index + 1 < lines.length &&
    isTableRow(lines[index]!.text) &&
    isTableSeparator(lines[index + 1]!.text)
  );
}

function parseStructuralBlocks(content: string): StructuralBlock[] {
  const lines = sourceLines(content);
  const blocks: StructuralBlock[] = [];
  const headingPath: string[] = [];
  let pendingHeading: SourceLine[] = [];
  let paragraph: SourceLine[] = [];

  const section = () => headingPath.filter(Boolean).join(" > ");
  const takePrefix = () => {
    const linesToReturn = pendingHeading;
    pendingHeading = [];
    return linesToReturn;
  };
  const pushBlock = (
    kind: StructuralBlock["kind"],
    prefixLines: SourceLine[],
    bodyLines: SourceLine[],
  ) => {
    if (prefixLines.length === 0 && bodyLines.length === 0) return;
    const allLines = [...prefixLines, ...bodyLines];
    blocks.push({
      kind,
      prefix: prefixLines.map((line) => line.text).join(""),
      content: bodyLines.map((line) => line.text).join(""),
      headingPath: section(),
      startLine: allLines[0]?.number ?? 1,
      contentStartLine:
        bodyLines[0]?.number ?? allLines[0]?.number ?? 1,
      endLine: allLines[allLines.length - 1]?.number ?? 1,
    });
  };
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    pushBlock("paragraph", takePrefix(), paragraph);
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const heading = headingMatch(line.text);
    if (heading) {
      flushParagraph();
      pendingHeading.push(line);
      headingPath.splice(heading.level - 1);
      headingPath[heading.level - 1] = heading.title;
      continue;
    }

    const fence = openingFence(line.text);
    if (fence) {
      flushParagraph();
      const prefix = takePrefix();
      const codeLines = [line];
      let end = index;
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        codeLines.push(lines[cursor]!);
        end = cursor;
        if (closesFence(lines[cursor]!.text, fence.character, fence.marker.length)) {
          break;
        }
      }
      pushBlock("code", prefix, codeLines);
      index = end;
      continue;
    }

    if (hasTableHeader(lines, index)) {
      flushParagraph();
      const prefix = takePrefix();
      const tableLines = [line, lines[index + 1]!];
      let end = index + 1;
      for (let cursor = index + 2; cursor < lines.length; cursor += 1) {
        if (!isTableRow(lines[cursor]!.text)) break;
        tableLines.push(lines[cursor]!);
        end = cursor;
      }
      pushBlock("table", prefix, tableLines);
      index = end;
      continue;
    }

    if (lineBody(line.text).trim() === "") {
      if (paragraph.length > 0) {
        paragraph.push(line);
        flushParagraph();
      } else if (pendingHeading.length > 0) {
        pendingHeading.push(line);
      } else {
        pushBlock("paragraph", [], [line]);
      }
      continue;
    }
    paragraph.push(line);
  }

  flushParagraph();
  if (pendingHeading.length > 0) pushBlock("paragraph", takePrefix(), []);
  return blocks;
}

function chooseTextBoundary(value: string, start: number, hardEnd: number): number {
  const window = value.slice(start, hardEnd);
  const minimumUseful = Math.floor(byteLength(window) * 0.55);
  const delimiters = ["\n\n", "\n", "|", ". ", "; ", " "];
  for (const delimiter of delimiters) {
    const index = window.lastIndexOf(delimiter);
    const end = index < 0 ? -1 : start + index + delimiter.length;
    if (end > start && byteLength(value.slice(start, end)) >= minimumUseful) {
      return end;
    }
  }
  return hardEnd;
}

/** Splits without cutting a UTF-16 surrogate pair and prefers readable boundaries. */
function splitUtf8Bounded(value: string, maxBytes: number): string[] {
  if (byteLength(value) <= maxBytes) return value ? [value] : [];
  const result: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = start;
    let bytes = 0;
    while (end < value.length) {
      const codePoint = value.codePointAt(end)!;
      const character = String.fromCodePoint(codePoint);
      const size = byteLength(character);
      if (bytes + size > maxBytes) break;
      bytes += size;
      end += character.length;
    }
    if (end === start) throw new RangeError("UTF-8 chunk budget is too small");
    const boundary = end < value.length ? chooseTextBoundary(value, start, end) : end;
    result.push(value.slice(start, boundary));
    start = boundary;
  }
  return result;
}

function formatHeading(
  headingPath: string,
  startLine: number,
  endLine: number,
  splitLabel?: string,
): string {
  const pieces = [
    headingPath || "Document",
    "lines " + startLine + "-" + endLine,
    splitLabel,
  ].filter((piece): piece is string => Boolean(piece));
  return pieces.join(" · ").slice(0, 500);
}

function lineCount(value: string): number {
  return (value.match(/\r\n|\n|\r/gu) ?? []).length;
}

function splitGenericBlock(block: StructuralBlock): Array<{
  content: string;
  startLine: number;
  endLine: number;
}> {
  const full = block.prefix + block.content;
  const parts = splitUtf8Bounded(full, KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes);
  let line = block.startLine;
  return parts.map((content) => {
    const count = lineCount(content);
    const endLine = Math.max(line, line + Math.max(0, count - 1));
    const part = { content, startLine: line, endLine };
    line += count;
    return part;
  });
}

function splitCodeBlock(block: StructuralBlock): Array<{
  content: string;
  startLine: number;
  endLine: number;
  splitLabel: string;
}> | null {
  const lines = sourceLines(block.content, block.contentStartLine);
  if (lines.length < 2) return null;
  const fence = openingFence(lines[0]!.text);
  if (!fence) return null;
  let closeIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (closesFence(lines[index]!.text, fence.character, fence.marker.length)) {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex < 0) return null;

  const opening = lines[0]!.text;
  const closing = lines[closeIndex]!.text;
  const body = lines.slice(1, closeIndex).map((line) => line.text).join("");
  const wrapperBytes =
    byteLength(block.prefix) + byteLength(opening) + byteLength(closing) + 1;
  const bodyBudget = KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes - wrapperBytes;
  if (bodyBudget < 1) return null;
  const parts = splitUtf8Bounded(body, bodyBudget);
  if (parts.length <= 1) return null;

  let line = lines[1]?.number ?? block.contentStartLine + 1;
  return parts.map((part, index) => {
    const separator = /(?:\r\n|\n|\r)$/u.test(part) ? "" : "\n";
    const content = block.prefix + opening + part + separator + closing;
    const count = lineCount(part);
    const endLine = Math.max(line, line + Math.max(0, count - 1));
    const result = {
      content,
      startLine: block.startLine,
      endLine,
      splitLabel: "code block part " + (index + 1) + "/" + parts.length,
    };
    line += count;
    return result;
  });
}

function splitTableBlock(block: StructuralBlock): Array<{
  content: string;
  startLine: number;
  endLine: number;
  splitLabel: string;
}> | null {
  const lines = sourceLines(block.content, block.contentStartLine);
  if (lines.length < 2 || !isTableSeparator(lines[1]!.text)) return null;
  const header = lines.slice(0, 2).map((line) => line.text).join("");
  const headerBytes = byteLength(block.prefix + header);
  const rowBudget =
    KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes - headerBytes;
  if (rowBudget < 1) return null;

  const groups: Array<{
    rows: string[];
    startLine: number;
    endLine: number;
    splitLabel?: string;
  }> = [];
  let rows: string[] = [];
  let rowBytes = 0;
  let startLine = lines[0]!.number;
  let endLine = lines[1]!.number;
  const flushRows = () => {
    if (rows.length === 0) return;
    groups.push({ rows, startLine, endLine });
    rows = [];
    rowBytes = 0;
    startLine = lines[0]!.number;
    endLine = lines[1]!.number;
  };

  for (const row of lines.slice(2)) {
    const size = byteLength(row.text);
    if (size > rowBudget) {
      flushRows();
      const pieces = splitUtf8Bounded(row.text, rowBudget);
      pieces.forEach((piece, index) =>
        groups.push({
          rows: [piece],
          startLine: lines[0]!.number,
          endLine: row.number,
          splitLabel:
            "table row line " +
            row.number +
            " part " +
            (index + 1) +
            "/" +
            pieces.length,
        }),
      );
      continue;
    }
    if (rowBytes + size > rowBudget) flushRows();
    if (rows.length === 0) startLine = lines[0]!.number;
    rows.push(row.text);
    rowBytes += size;
    endLine = row.number;
  }
  flushRows();
  if (groups.length === 0) {
    groups.push({
      rows: [],
      startLine: lines[0]!.number,
      endLine: lines[1]!.number,
    });
  }

  return groups.map((group, index) => ({
    content: block.prefix + header + group.rows.join(""),
    startLine: group.startLine,
    endLine: group.endLine,
    splitLabel:
      group.splitLabel ??
      "table part " + (index + 1) + "/" + groups.length,
  }));
}

function makeChunk(
  ordinal: number,
  content: string,
  headingPath: string,
  startLine: number,
  endLine: number,
  splitLabel?: string,
): KnowledgeTextChunk {
  if (byteLength(content) > KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes) {
    throw new RangeError("Knowledge chunk exceeded its UTF-8 byte ceiling");
  }
  return {
    ordinal,
    content,
    heading: formatHeading(headingPath, startLine, endLine, splitLabel),
  };
}

/** Structure-aware Markdown/plain-text chunking with a strict UTF-8 byte ceiling. */
export function splitKnowledgeText(content: string): KnowledgeTextChunk[] {
  const chunks: KnowledgeTextChunk[] = [];
  let current: ChunkAccumulator | null = null;
  const flush = () => {
    if (!current) return;
    chunks.push(
      makeChunk(
        chunks.length,
        current.parts.join(""),
        current.headingPath,
        current.startLine,
        current.endLine,
      ),
    );
    current = null;
  };

  for (const block of parseStructuralBlocks(content)) {
    const blockContent = block.prefix + block.content;
    const blockBytes = byteLength(blockContent);
    if (blockBytes <= KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes) {
      const combinedBytes = (current?.bytes ?? 0) + blockBytes;
      if (
        current &&
        (current.headingPath !== block.headingPath ||
          combinedBytes > KNOWLEDGE_CHUNKING_POLICY.maxChunkBytes)
      ) {
        flush();
      }
      if (!current) {
        current = {
          parts: [],
          bytes: 0,
          headingPath: block.headingPath,
          startLine: block.startLine,
          endLine: block.endLine,
        };
      }
      current.parts.push(blockContent);
      current.bytes += blockBytes;
      current.endLine = block.endLine;
      continue;
    }

    flush();
    const splitParts =
      block.kind === "table"
        ? splitTableBlock(block)
        : block.kind === "code"
          ? splitCodeBlock(block)
          : null;
    const parts =
      splitParts ??
      splitGenericBlock(block).map((part, index, all) => ({
        ...part,
        splitLabel:
          block.kind +
          " block part " +
          (index + 1) +
          "/" +
          all.length,
      }));
    for (const part of parts) {
      chunks.push(
        makeChunk(
          chunks.length,
          part.content,
          block.headingPath,
          part.startLine,
          part.endLine,
          part.splitLabel,
        ),
      );
    }
  }
  flush();
  return chunks;
}
