import { KnowledgeOperationError } from "@promptlab/db";

import { decodeXmlEntities } from "./xml";

/** HTML or XHTML to Markdown-like text: headings, list items, rows and paragraphs. */
export function htmlToText(html: string): string {
  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(
      /<(script|style|noscript|template|head|svg)\b[\s\S]*?<\/\1\s*>/giu,
      "",
    );
  const body =
    /<body\b[^>]*>([\s\S]*)<\/body>/iu.exec(withoutNoise)?.[1] ?? withoutNoise;
  const marked = body
    .replace(
      /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/giu,
      (_, level: string, inner: string) =>
        `\n\n${"#".repeat(Number(level))} ${inner
          .replace(/<[^>]+>/gu, " ")
          .replace(/\s+/gu, " ")
          .trim()}\n\n`,
    )
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<br\b[^>]*\/?>/giu, "\n")
    .replace(/<\/(td|th)\s*>/giu, " | ")
    .replace(/<tr\b[^>]*>/giu, "\n| ")
    .replace(
      /<\/(p|div|section|article|blockquote|pre|ul|ol|table|tr|header|footer|figure|dd|dt)\s*>/giu,
      "\n\n",
    )
    .replace(/<[^>]+>/gu, "");
  return decodeXmlEntities(marked)
    .replace(/[ \t ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

const RTF_SKIP_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "themedata",
  "colorschememapping",
  "datastore",
  "latentstyles",
  "listtable",
  "listoverridetable",
  "rsidtbl",
  "generator",
  "xmlnstbl",
  "mmathPr",
  "header",
  "footer",
  "headerl",
  "headerr",
  "footerl",
  "footerr",
  "fldinst",
]);

/** Minimal RTF reader: keeps text, paragraphs, tabs and Unicode escapes. */
export function rtfToText(rtf: string): string {
  if (!rtf.trimStart().startsWith("{\\rtf")) {
    throw new KnowledgeOperationError(
      "SOURCE_CONTENT_INVALID",
      "File RTF tidak valid.",
    );
  }
  const cp1252 = new TextDecoder("windows-1252");
  const output: string[] = [];
  const stack: { skip: boolean; unicodeSkip: number }[] = [];
  let skip = false;
  let unicodeSkip = 1;
  let pendingSkip = 0;
  let index = 0;
  const emit = (value: string) => {
    if (pendingSkip > 0) {
      pendingSkip -= 1;
      return;
    }
    if (!skip) output.push(value);
  };
  while (index < rtf.length) {
    const char = rtf[index]!;
    if (char === "{") {
      stack.push({ skip, unicodeSkip });
      index += 1;
      if (rtf.startsWith("\\*", index)) skip = true;
      continue;
    }
    if (char === "}") {
      const previous = stack.pop();
      skip = previous?.skip ?? false;
      unicodeSkip = previous?.unicodeSkip ?? 1;
      index += 1;
      continue;
    }
    if (char !== "\\") {
      if (char !== "\r" && char !== "\n") emit(char);
      index += 1;
      continue;
    }
    const next = rtf[index + 1] ?? "";
    if (next === "\\" || next === "{" || next === "}") {
      emit(next);
      index += 2;
      continue;
    }
    if (next === "'") {
      const byte = Number.parseInt(rtf.slice(index + 2, index + 4), 16);
      if (Number.isFinite(byte)) emit(cp1252.decode(new Uint8Array([byte])));
      index += 4;
      continue;
    }
    if (next === "~") {
      emit(" ");
      index += 2;
      continue;
    }
    if (!/[a-z]/iu.test(next)) {
      index += 2;
      continue;
    }
    const match = /^([a-z]+)(-?\d+)? ?/iu.exec(
      rtf.slice(index + 1, index + 40),
    );
    const word = match?.[1] ?? "";
    const parameter = match?.[2];
    index += 1 + (match?.[0].length ?? 1);
    if (RTF_SKIP_DESTINATIONS.has(word)) {
      skip = true;
      continue;
    }
    switch (word) {
      case "par":
      case "line":
      case "sect":
      case "page":
        emit("\n");
        break;
      case "row":
        emit("\n");
        break;
      case "cell":
      case "tab":
        emit("\t");
        break;
      case "uc":
        unicodeSkip = Number(parameter ?? "1");
        break;
      case "u": {
        const code = Number(parameter ?? "0");
        emit(String.fromCharCode(code < 0 ? code + 65_536 : code));
        pendingSkip = unicodeSkip;
        break;
      }
      default:
        break;
    }
  }
  return output
    .join("")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Pretty-prints minified JSON so the structure-aware chunker can split it. */
export function jsonToText(text: string, maxBytes: number): string {
  try {
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    return Buffer.byteLength(pretty, "utf8") <= maxBytes ? pretty : text;
  } catch {
    return text;
  }
}
