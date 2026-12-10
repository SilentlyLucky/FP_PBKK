import { KnowledgeOperationError } from "@promptlab/db";

import { htmlToText } from "./text-formats";
import {
  collapseWhitespace,
  decodeXmlEntities,
  markdownTable,
  xmlAttribute,
  xmlElements,
} from "./xml";
import { ZipArchive } from "./zip";

/**
 * Text extraction for rich documents, as the OpenAI file-input flow does for
 * .docx/.pptx/.odt and the Claude Files API guidance recommends ("convert the
 * files to plain text"). Structure that helps retrieval is kept as Markdown:
 * headings, list items, tables and slide boundaries.
 */

function invalid(message: string): never {
  throw new KnowledgeOperationError("SOURCE_CONTENT_INVALID", message);
}

function resolveTarget(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== "." && segment !== "") parts.push(segment);
  }
  return parts.join("/");
}

function relationships(
  archive: ZipArchive,
  relsPath: string,
  basePath: string,
) {
  const map = new Map<string, { target: string; type: string }>();
  const xml = archive.readText(relsPath) ?? "";
  for (const relation of xmlElements(xml, "Relationship")) {
    const id = xmlAttribute(relation.open, "Id");
    const target = xmlAttribute(relation.open, "Target");
    const mode = xmlAttribute(relation.open, "TargetMode");
    if (!id || !target || mode === "External") continue;
    map.set(id, {
      target: resolveTarget(basePath, target),
      type: xmlAttribute(relation.open, "Type") ?? "",
    });
  }
  return map;
}

function joinBlocks(blocks: readonly string[]): string {
  return blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------- DOCX

function docxHeadingLevels(archive: ZipArchive): Map<string, number> {
  const levels = new Map<string, number>();
  const styles = archive.readText("word/styles.xml") ?? "";
  for (const style of xmlElements(styles, "w:style")) {
    const id = xmlAttribute(style.open, "w:styleId");
    if (!id) continue;
    const name = (
      /<w:name\b[^>]*w:val="([^"]*)"/u.exec(style.inner)?.[1] ?? ""
    ).toLowerCase();
    const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/u.exec(style.inner)?.[1];
    const named = /^(heading|judul)\s*(\d)$/u.exec(name);
    if (name === "title" || name === "judul") levels.set(id, 1);
    else if (named) levels.set(id, Math.min(6, Number(named[2])));
    else if (outline !== undefined)
      levels.set(id, Math.min(6, Number(outline) + 1));
  }
  return levels;
}

function docxParagraphText(xml: string): string {
  let text = "";
  const pattern =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<w:noBreakHyphen\b[^>]*\/>/gu;
  for (const match of xml.matchAll(pattern)) {
    if (match[1] !== undefined) text += decodeXmlEntities(match[1]);
    else if (match[0].startsWith("<w:tab")) text += "\t";
    else if (match[0].startsWith("<w:noBreakHyphen")) text += "-";
    else text += "\n";
  }
  return text;
}

function docxParagraph(
  xml: string,
  headingLevels: Map<string, number>,
): string {
  const text = docxParagraphText(xml).replace(/[ \t]+$/gmu, "");
  if (!text.trim()) return "";
  const styleId = /<w:pStyle\b[^>]*w:val="([^"]*)"/u.exec(xml)?.[1];
  const outline = /<w:pPr\b[\s\S]*?<w:outlineLvl\b[^>]*w:val="(\d+)"/u.exec(
    xml,
  )?.[1];
  const level =
    (styleId ? headingLevels.get(styleId) : undefined) ??
    (outline !== undefined ? Math.min(6, Number(outline) + 1) : undefined);
  if (level !== undefined)
    return `${"#".repeat(level)} ${collapseWhitespace(text)}`;
  const numbering = /<w:numPr\b[\s\S]*?<\/w:numPr>/u.exec(xml)?.[0];
  if (numbering) {
    const depth = Number(
      /<w:ilvl\b[^>]*w:val="(\d+)"/u.exec(numbering)?.[1] ?? "0",
    );
    return `${"  ".repeat(Math.min(depth, 6))}- ${text.trim()}`;
  }
  return text.trim();
}

function docxTable(xml: string): string {
  const rows: string[][] = [];
  for (const row of xmlElements(xml, "w:tr")) {
    const cells: string[] = [];
    for (const cell of xmlElements(row.inner, "w:tc")) {
      const paragraphs = [
        ...cell.inner.matchAll(/<w:p\b[\s\S]*?<\/w:p>/gu),
      ].map((match) => collapseWhitespace(docxParagraphText(match[0])));
      cells.push(paragraphs.filter(Boolean).join(" "));
    }
    if (cells.some((cell) => cell.trim())) rows.push(cells);
  }
  return markdownTable(rows);
}

export function extractDocx(archive: ZipArchive): string {
  const document = archive.readText("word/document.xml");
  if (!document) invalid("File Word tidak memiliki word/document.xml.");
  const headingLevels = docxHeadingLevels(archive);
  const body =
    /<w:body\b[^>]*>([\s\S]*)<\/w:body>/u.exec(document)?.[1] ?? document;
  const blocks: string[] = [];
  const pattern =
    /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[^>]*\/>|<w:p\b[\s\S]*?<\/w:p>/gu;
  for (const match of body.matchAll(pattern)) {
    blocks.push(
      match[0].startsWith("<w:tbl")
        ? docxTable(match[0])
        : docxParagraph(match[0], headingLevels),
    );
  }
  const footnotes = archive.readText("word/footnotes.xml");
  if (footnotes) {
    const notes = [
      ...footnotes.matchAll(/<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/gu),
    ]
      .filter(
        (match) =>
          !/w:type="(separator|continuationSeparator)"/u.test(match[1] ?? ""),
      )
      .map((match) => collapseWhitespace(docxParagraphText(match[2] ?? "")))
      .filter(Boolean);
    if (notes.length) {
      blocks.push(
        "## Catatan kaki",
        notes.map((note, index) => `${index + 1}. ${note}`).join("\n"),
      );
    }
  }
  return joinBlocks(blocks);
}

// ---------------------------------------------------------------- PPTX

function drawingParagraphs(xml: string): string[] {
  const lines: string[] = [];
  for (const paragraph of xmlElements(xml, "a:p")) {
    let text = "";
    for (const match of paragraph.inner.matchAll(
      /<a:t>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/gu,
    )) {
      text += match[1] !== undefined ? decodeXmlEntities(match[1]) : "\n";
    }
    if (text.trim()) lines.push(text.trim());
  }
  return lines;
}

export function extractPptx(archive: ZipArchive): string {
  const presentation = archive.readText("ppt/presentation.xml");
  if (!presentation)
    invalid("File PowerPoint tidak memiliki ppt/presentation.xml.");
  const rels = relationships(
    archive,
    "ppt/_rels/presentation.xml.rels",
    "ppt/presentation.xml",
  );
  const slidePaths: string[] = [];
  for (const slide of xmlElements(presentation, "p:sldId")) {
    const id = xmlAttribute(slide.open, "r:id");
    const target = id ? rels.get(id)?.target : undefined;
    if (target) slidePaths.push(target);
  }
  if (!slidePaths.length) invalid("File PowerPoint tidak memiliki slide.");
  const blocks: string[] = [];
  slidePaths.forEach((path, index) => {
    const slide = archive.readText(path);
    if (!slide) return;
    const lines = drawingParagraphs(slide);
    const slideName = path.split("/").pop()!;
    const slideRels = relationships(
      archive,
      path.replace(slideName, `_rels/${slideName}.rels`),
      path,
    );
    const notesPath = [...slideRels.values()].find((relation) =>
      relation.type.endsWith("/notesSlide"),
    )?.target;
    const notes = notesPath
      ? drawingParagraphs(archive.readText(notesPath) ?? "").filter(
          (line) => !/^\d+$/u.test(line),
        )
      : [];
    const [title, ...rest] = lines;
    blocks.push(
      [
        `## Slide ${index + 1}${title ? `: ${collapseWhitespace(title)}` : ""}`,
        rest.join("\n"),
        notes.length ? `Catatan pembicara: ${notes.join(" ")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  });
  return joinBlocks(blocks);
}

// ---------------------------------------------------------------- ODT

function odfInlineText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<text:s\b[^>]*text:c="(\d+)"[^>]*\/>/gu, (_, count: string) =>
        " ".repeat(Math.min(Number(count), 40)),
      )
      .replace(/<text:s\b[^>]*\/>/gu, " ")
      .replace(/<text:tab\b[^>]*\/>/gu, "\t")
      .replace(/<text:line-break\b[^>]*\/>/gu, "\n")
      .replace(/<text:note\b[\s\S]*?<\/text:note>/gu, "")
      .replace(/<[^>]+>/gu, ""),
  );
}

export function extractOdt(archive: ZipArchive): string {
  const content = archive.readText("content.xml");
  if (!content) invalid("File OpenDocument tidak memiliki content.xml.");
  const body =
    /<office:text\b[^>]*>([\s\S]*)<\/office:text>/u.exec(content)?.[1] ??
    content;
  const blocks: string[] = [];
  const pattern =
    /<table:table\b[\s\S]*?<\/table:table>|<text:h\b([^>]*)>([\s\S]*?)<\/text:h>|<text:list-item\b[^>]*>([\s\S]*?)<\/text:list-item>|<text:p\b[^>]*\/>|<text:p\b[^>]*>([\s\S]*?)<\/text:p>/gu;
  for (const match of body.matchAll(pattern)) {
    if (match[0].startsWith("<table:table")) {
      const rows = [...xmlElements(match[0], "table:table-row")].map((row) =>
        [...xmlElements(row.inner, "table:table-cell")].map((cell) =>
          collapseWhitespace(odfInlineText(cell.inner)),
        ),
      );
      blocks.push(markdownTable(rows.filter((row) => row.some(Boolean))));
    } else if (match[2] !== undefined) {
      const level = Number(
        xmlAttribute(` ${match[1] ?? ""}`, "text:outline-level") ?? "1",
      );
      const text = collapseWhitespace(odfInlineText(match[2]));
      if (text)
        blocks.push(`${"#".repeat(Math.min(6, Math.max(1, level)))} ${text}`);
    } else if (match[3] !== undefined) {
      const text = collapseWhitespace(odfInlineText(match[3]));
      if (text) blocks.push(`- ${text}`);
    } else if (match[4] !== undefined) {
      blocks.push(odfInlineText(match[4]).trim());
    }
  }
  return joinBlocks(blocks);
}

// ---------------------------------------------------------------- EPUB

export function extractEpub(archive: ZipArchive): string {
  const container = archive.readText("META-INF/container.xml");
  const rootPath = container
    ? xmlAttribute(
        [...xmlElements(container, "rootfile")][0]?.open ?? "",
        "full-path",
      )
    : null;
  const opf = rootPath ? archive.readText(rootPath) : null;
  if (!rootPath || !opf)
    invalid("File EPUB tidak memiliki daftar isi yang terbaca.");
  const manifest = new Map<string, string>();
  for (const item of xmlElements(opf, "item")) {
    const id = xmlAttribute(item.open, "id");
    const href = xmlAttribute(item.open, "href");
    if (id && href)
      manifest.set(id, resolveTarget(rootPath, decodeURIComponent(href)));
  }
  const blocks: string[] = [];
  for (const itemref of xmlElements(opf, "itemref")) {
    const id = xmlAttribute(itemref.open, "idref");
    const path = id ? manifest.get(id) : undefined;
    const html = path ? archive.readText(path) : null;
    if (html) blocks.push(htmlToText(html));
  }
  if (!blocks.some(Boolean))
    invalid("File EPUB tidak berisi teks yang terbaca.");
  return joinBlocks(blocks);
}
