/** Small helpers for the well-defined XML parts of Office and OpenDocument files. */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/giu,
    (match, entity: string) => {
      if (entity[0] === "#") {
        const code =
          entity[1] === "x" || entity[1] === "X"
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

/** Reads one attribute from an opening tag string. */
export function xmlAttribute(tag: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(
    `\\s${escaped}\\s*=\\s*("([^"]*)"|'([^']*)')`,
    "u",
  ).exec(tag);
  if (!match) return null;
  return decodeXmlEntities(match[2] ?? match[3] ?? "");
}

/** Iterates elements `<tag ...>...</tag>` or `<tag .../>` without nesting of the same tag. */
export function* xmlElements(
  xml: string,
  tag: string,
): Generator<{ open: string; inner: string }> {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(
    `<${escaped}(?=[\\s>/])([^>]*?)(?:/>|>([\\s\\S]*?)</${escaped}>)`,
    "gu",
  );
  for (const match of xml.matchAll(pattern)) {
    yield { open: match[1] ?? "", inner: match[2] ?? "" };
  }
}

export function collapseWhitespace(value: string): string {
  return value.replace(/[ \t ]+/gu, " ").trim();
}

/** Escapes a value for one Markdown table cell and keeps it on one line. */
export function markdownCell(value: string, maxChars = 200): string {
  const single = value
    .replace(/\r?\n|\r/gu, " ")
    .replace(/\|/gu, "\\|")
    .trim();
  return single.length > maxChars
    ? `${single.slice(0, maxChars)} [dipotong]`
    : single;
}

export function markdownTable(rows: readonly (readonly string[])[]): string {
  if (!rows.length) return "";
  const width = Math.max(1, ...rows.map((row) => row.length));
  const normalize = (row: readonly string[]) =>
    `| ${Array.from({ length: width }, (_, index) => markdownCell(row[index] ?? "")).join(" | ")} |`;
  const [header, ...body] = rows;
  return [
    normalize(header!),
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...body.map(normalize),
  ].join("\n");
}
