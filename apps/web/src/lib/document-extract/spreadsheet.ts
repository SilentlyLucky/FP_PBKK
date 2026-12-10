import { KnowledgeOperationError } from "@promptlab/db";

import {
  decodeXmlEntities,
  markdownCell,
  markdownTable,
  xmlAttribute,
  xmlElements,
} from "./xml";
import { ZipArchive } from "./zip";

/**
 * Spreadsheet conversion modeled on the OpenAI file-input spreadsheet flow
 * (header metadata and a summary instead of whole sheets, up to 1,000 rows per
 * sheet) and the Claude guidance to hand spreadsheets to the model as text.
 * Column statistics are computed over every parsed row, so the model still
 * knows totals and ranges when only part of a large sheet fits in the source.
 */
export interface SheetData {
  name: string;
  rows: string[][];
  /** Rows seen in the file, including rows beyond the parse cap. */
  totalRows: number;
  parseCapped: boolean;
}

export const MAX_PARSED_ROWS_PER_SHEET = 20_000;
export const MAX_INCLUDED_ROWS_PER_SHEET = 1_000;
export const MAX_COLUMNS = 200;
const MAX_SHEETS = 50;

function invalid(message: string): never {
  throw new KnowledgeOperationError("SOURCE_CONTENT_INVALID", message);
}

// ---------------------------------------------------------------- CSV / TSV

export function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, 4_096).split(/\r?\n/u, 1)[0] ?? "";
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = 0;
  for (const candidate of candidates) {
    let count = 0;
    let quoted = false;
    for (const char of firstLine) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/** RFC 4180 parser with quoted fields, escaped quotes and CRLF or LF rows. */
export function parseDelimited(
  text: string,
  delimiter: string,
  name: string,
): SheetData {
  const rows: string[][] = [];
  let totalRows = 0;
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const pushRow = () => {
    row.push(field);
    field = "";
    if (row.some((cell) => cell.trim() !== "")) {
      totalRows += 1;
      if (rows.length < MAX_PARSED_ROWS_PER_SHEET) {
        rows.push(row.slice(0, MAX_COLUMNS));
      }
    }
    row = [];
  };
  for (; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"' && field === "") {
      quoted = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      pushRow();
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length) pushRow();
  return {
    name,
    rows,
    totalRows,
    parseCapped: totalRows > rows.length,
  };
}

// ---------------------------------------------------------------- XLSX

function columnIndex(reference: string): number {
  let index = 0;
  for (const char of reference.toUpperCase()) {
    const code = char.charCodeAt(0);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

function textRuns(xml: string): string {
  // Phonetic hints (rPh) are not part of the visible value.
  const visible = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/gu, "");
  let text = "";
  for (const element of xmlElements(visible, "t")) {
    text += decodeXmlEntities(element.inner);
  }
  return text;
}

const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57,
]);

function isDateFormatCode(code: string): boolean {
  const cleaned = code
    .replace(/"[^"]*"/gu, "")
    .replace(/\[[^\]]*\]/gu, "")
    .replace(/\\./gu, "");
  return /[dmyhs]/iu.test(cleaned) && !/^[#0.,%\s]*$/u.test(cleaned);
}

function excelSerialToIso(serial: number, date1904: boolean): string {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const milliseconds = Math.round(serial * 86_400_000);
  const date = new Date(epoch + milliseconds);
  if (Number.isNaN(date.getTime())) return String(serial);
  const iso = date.toISOString();
  return milliseconds % 86_400_000 === 0
    ? iso.slice(0, 10)
    : iso.slice(0, 19).replace("T", " ");
}

function formatNumber(raw: string): string {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  if (Number.isInteger(value)) return String(value);
  return String(Number.parseFloat(value.toPrecision(15)));
}

function resolveTarget(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

export function parseXlsx(archive: ZipArchive): SheetData[] {
  const workbook = archive.readText("xl/workbook.xml");
  if (!workbook) invalid("File Excel tidak memiliki workbook.");
  const date1904 = /<workbookPr\b[^>]*date1904\s*=\s*"(1|true)"/u.test(
    workbook,
  );
  const relationships = new Map<string, string>();
  const relsXml = archive.readText("xl/_rels/workbook.xml.rels") ?? "";
  for (const relation of xmlElements(relsXml, "Relationship")) {
    const id = xmlAttribute(relation.open, "Id");
    const target = xmlAttribute(relation.open, "Target");
    if (id && target)
      relationships.set(id, resolveTarget("xl/workbook.xml", target));
  }

  const sharedStrings: string[] = [];
  const sharedXml = archive.readText("xl/sharedStrings.xml");
  if (sharedXml) {
    for (const item of xmlElements(sharedXml, "si")) {
      sharedStrings.push(textRuns(item.inner));
    }
  }

  const dateStyles = new Set<number>();
  const stylesXml = archive.readText("xl/styles.xml");
  if (stylesXml) {
    const customDateFormats = new Set<number>();
    for (const format of xmlElements(stylesXml, "numFmt")) {
      const id = Number(xmlAttribute(format.open, "numFmtId"));
      const code = xmlAttribute(format.open, "formatCode") ?? "";
      if (Number.isInteger(id) && isDateFormatCode(code))
        customDateFormats.add(id);
    }
    const cellXfs =
      /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/u.exec(stylesXml)?.[1] ?? "";
    let styleIndex = 0;
    for (const xf of xmlElements(cellXfs, "xf")) {
      const formatId = Number(xmlAttribute(xf.open, "numFmtId") ?? "0");
      if (
        BUILTIN_DATE_FORMATS.has(formatId) ||
        customDateFormats.has(formatId)
      ) {
        dateStyles.add(styleIndex);
      }
      styleIndex += 1;
    }
  }

  const sheets: SheetData[] = [];
  for (const sheet of xmlElements(workbook, "sheet")) {
    if (sheets.length >= MAX_SHEETS) break;
    const name =
      xmlAttribute(sheet.open, "name") ?? `Sheet ${sheets.length + 1}`;
    const relationId =
      xmlAttribute(sheet.open, "r:id") ?? xmlAttribute(sheet.open, "id");
    const path = relationId ? relationships.get(relationId) : undefined;
    const sheetXml = path ? archive.readText(path) : null;
    if (!sheetXml) continue;
    const rows: string[][] = [];
    let totalRows = 0;
    const data =
      /<sheetData\b[^>]*>([\s\S]*)<\/sheetData>/u.exec(sheetXml)?.[1] ?? "";
    for (const row of xmlElements(data, "row")) {
      const cells: string[] = [];
      let nextColumn = 0;
      for (const cell of xmlElements(row.inner, "c")) {
        const reference = xmlAttribute(cell.open, "r");
        const column = reference ? columnIndex(reference) : nextColumn;
        nextColumn = column + 1;
        if (column < 0 || column >= MAX_COLUMNS) continue;
        const type = xmlAttribute(cell.open, "t");
        const style = Number(xmlAttribute(cell.open, "s") ?? "-1");
        const rawValue = /<v>([\s\S]*?)<\/v>/u.exec(cell.inner)?.[1];
        let value = "";
        if (type === "s" && rawValue !== undefined) {
          value = sharedStrings[Number(rawValue)] ?? "";
        } else if (type === "inlineStr") {
          value = textRuns(cell.inner);
        } else if (type === "b") {
          value = rawValue === "1" ? "TRUE" : "FALSE";
        } else if (type === "str" || type === "e") {
          value = decodeXmlEntities(rawValue ?? "");
        } else if (rawValue !== undefined) {
          const decoded = decodeXmlEntities(rawValue);
          value =
            dateStyles.has(style) && Number.isFinite(Number(decoded))
              ? excelSerialToIso(Number(decoded), date1904)
              : formatNumber(decoded);
        }
        while (cells.length < column) cells.push("");
        cells[column] = value;
      }
      if (!cells.some((cell) => cell.trim() !== "")) continue;
      totalRows += 1;
      if (rows.length < MAX_PARSED_ROWS_PER_SHEET) rows.push(cells);
    }
    sheets.push({
      name,
      rows,
      totalRows,
      parseCapped: totalRows > rows.length,
    });
  }
  if (!sheets.length) invalid("File Excel tidak memiliki sheet yang terbaca.");
  return sheets;
}

// ---------------------------------------------------------------- ODS

export function parseOds(archive: ZipArchive): SheetData[] {
  const content = archive.readText("content.xml");
  if (!content) invalid("File OpenDocument tidak memiliki content.xml.");
  const sheets: SheetData[] = [];
  for (const table of xmlElements(content, "table:table")) {
    if (sheets.length >= MAX_SHEETS) break;
    const name =
      xmlAttribute(`<x ${table.open}>`, "table:name") ??
      `Sheet ${sheets.length + 1}`;
    const rows: string[][] = [];
    let totalRows = 0;
    for (const row of xmlElements(table.inner, "table:table-row")) {
      const cells: string[] = [];
      const cellPattern =
        /<table:(?:covered-)?table-cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/gu;
      for (const match of row.inner.matchAll(cellPattern)) {
        const open = ` ${match[1] ?? ""}`;
        const inner = match[2] ?? "";
        const repeat = Math.min(
          MAX_COLUMNS,
          Math.max(
            1,
            Number(xmlAttribute(open, "table:number-columns-repeated") ?? "1"),
          ),
        );
        const valueType = xmlAttribute(open, "office:value-type");
        let value =
          valueType === "date"
            ? (xmlAttribute(open, "office:date-value") ?? "")
            : valueType === "boolean"
              ? String(
                  xmlAttribute(open, "office:boolean-value") ?? "",
                ).toUpperCase()
              : valueType && valueType !== "string"
                ? (xmlAttribute(open, "office:value") ?? "")
                : "";
        if (!value) {
          value = [...xmlElements(inner, "text:p")]
            .map((paragraph) =>
              decodeXmlEntities(paragraph.inner.replace(/<[^>]+>/gu, "")),
            )
            .join("\n");
        }
        for (
          let copy = 0;
          copy < repeat && cells.length < MAX_COLUMNS;
          copy += 1
        ) {
          cells.push(value);
        }
      }
      while (cells.length && cells[cells.length - 1] === "") cells.pop();
      if (!cells.some((cell) => cell.trim() !== "")) continue;
      const repeatRows = Math.max(
        1,
        Number(
          xmlAttribute(` ${row.open}`, "table:number-rows-repeated") ?? "1",
        ),
      );
      for (let copy = 0; copy < repeatRows; copy += 1) {
        totalRows += 1;
        if (rows.length < MAX_PARSED_ROWS_PER_SHEET) rows.push([...cells]);
        if (totalRows > MAX_PARSED_ROWS_PER_SHEET * 10) break;
      }
    }
    sheets.push({
      name,
      rows,
      totalRows,
      parseCapped: totalRows > rows.length,
    });
  }
  if (!sheets.length)
    invalid("File spreadsheet tidak memiliki sheet yang terbaca.");
  return sheets;
}

// ---------------------------------------------------------------- rendering

const NUMBER_PATTERN =
  /^[-+]?(\d+([.,]\d+)?|\d{1,3}(?:[.,]\d{3})+([.,]\d+)?)(e[-+]?\d+)?%?$/iu;
const DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/u;

function numericValue(value: string): number | null {
  const trimmed = value.trim();
  if (!NUMBER_PATTERN.test(trimmed)) return null;
  const plain = trimmed.replace(/%$/u, "");
  // Accept 1.234,5 and 1,234.5 as well as plain decimals.
  const normalized =
    /,\d{1,2}$/u.test(plain) && !/\.\d+$/u.test(plain)
      ? plain.replace(/\./gu, "").replace(",", ".")
      : plain.replace(/,/gu, "");
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

const formatter = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });

function describeColumn(values: readonly string[]): {
  kind: string;
  detail: string;
  filled: number;
} {
  const filled = values.filter((value) => value.trim() !== "");
  if (!filled.length) return { kind: "kosong", detail: "", filled: 0 };
  const numbers = filled
    .map(numericValue)
    .filter((value): value is number => value !== null);
  const dates = filled.filter((value) => DATE_PATTERN.test(value.trim()));
  if (numbers.length / filled.length >= 0.9) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const value of numbers) {
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
    }
    return {
      kind: "angka",
      filled: filled.length,
      detail: `min ${formatter.format(min)}, maks ${formatter.format(max)}, rata-rata ${formatter.format(sum / numbers.length)}, jumlah ${formatter.format(sum)}`,
    };
  }
  if (dates.length / filled.length >= 0.9) {
    const sorted = [...dates].map((value) => value.trim()).sort();
    return {
      kind: "tanggal",
      filled: filled.length,
      detail: `dari ${sorted[0]} sampai ${sorted[sorted.length - 1]}`,
    };
  }
  const counts = new Map<string, number>();
  for (const value of filled) {
    const key = value.trim();
    if (counts.size < 5_000 || counts.has(key)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const top = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([value, count]) => `${markdownCell(value, 40)} (${count})`)
    .join(", ");
  const unique =
    counts.size >= 5_000 ? "lebih dari 5.000" : formatter.format(counts.size);
  return {
    kind: numbers.length ? "campuran" : "teks",
    filled: filled.length,
    detail: `${unique} nilai unik, terbanyak: ${top}`,
  };
}

function columnLetter(index: number): string {
  let value = index + 1;
  let letters = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

interface PreparedSheet {
  sheet: SheetData;
  header: string[];
  body: string[][];
  summary: string;
}

function prepareSheet(sheet: SheetData): PreparedSheet {
  const [first = [], ...rest] = sheet.rows;
  const width = Math.min(
    MAX_COLUMNS,
    Math.max(first.length, ...rest.slice(0, 2_000).map((row) => row.length), 1),
  );
  const header = Array.from({ length: width }, (_, index) => {
    const value = (first[index] ?? "").trim();
    return value || `Kolom ${columnLetter(index)}`;
  });
  const body = rest.map((row) =>
    Array.from({ length: width }, (_, index) => row[index] ?? ""),
  );
  const statisticsRows = sheet.parseCapped
    ? `${formatter.format(body.length)} baris pertama`
    : "semua baris";
  const columnRows = header.slice(0, 40).map((name, index) => {
    const column = describeColumn(body.map((row) => row[index] ?? ""));
    return [name, formatter.format(column.filled), column.kind, column.detail];
  });
  const summaryTable = markdownTable([
    ["Kolom", "Terisi", "Jenis", "Ringkasan"],
    ...columnRows,
  ]);
  const extraColumns =
    header.length > 40
      ? `\n\n${header.length - 40} kolom lain tidak diringkas.`
      : "";
  const summary = [
    `Ringkasan: ${formatter.format(Math.max(0, sheet.totalRows - 1))} baris data dan ${header.length} kolom. Statistik dihitung dari ${statisticsRows}.`,
    "{{INCLUDED}}",
    "",
    summaryTable + extraColumns,
  ].join("\n");
  return { sheet, header, body, summary };
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Renders sheets as Markdown within a byte budget: every sheet keeps its
 * summary, then rows are shared fairly between sheets (unused share carries
 * over) with at most MAX_INCLUDED_ROWS_PER_SHEET rows per sheet.
 */
export function renderSpreadsheet(
  title: string,
  format: string,
  sheets: readonly SheetData[],
  maxBytes: number,
): { content: string; metadata: Record<string, unknown> } {
  const prepared = sheets
    .filter((sheet) => sheet.rows.length)
    .map(prepareSheet);
  if (!prepared.length) invalid("Spreadsheet tidak berisi data.");
  // A lone preamble would become its own near-empty chunk, so it is only
  // written when several sheets need an overview.
  const preamble =
    prepared.length > 1
      ? `# ${title}\n\nFormat ${format}, ${prepared.length} sheet: ${prepared.map((item) => item.sheet.name).join(", ")}. Setiap tabel memakai baris pertama sheet sebagai header.`
      : "";
  const includedNoteReserve = 220;
  const fixed =
    byteLength(preamble) +
    prepared.reduce(
      (sum, item) =>
        sum +
        byteLength(
          `\n\n## Sheet: ${item.sheet.name}\n\n${item.summary}\n\n### Data\n\n`,
        ) +
        includedNoteReserve +
        byteLength(markdownTable([item.header])),
      0,
    );
  let remaining = maxBytes - fixed;
  if (remaining < 0) {
    throw new KnowledgeOperationError(
      "SOURCE_TOO_LARGE",
      "Spreadsheet memiliki terlalu banyak sheet atau kolom untuk satu sumber.",
    );
  }
  const sections: string[] = preamble ? [preamble] : [];
  const metadataSheets: Record<string, unknown>[] = [];
  prepared.forEach((item, position) => {
    const share = Math.floor(remaining / (prepared.length - position));
    const headerLine = markdownTable([item.header]);
    const lines: string[] = [];
    let used = 0;
    for (const row of item.body) {
      if (lines.length >= MAX_INCLUDED_ROWS_PER_SHEET) break;
      const line = `| ${row.map((cell) => markdownCell(cell)).join(" | ")} |`;
      const lineBytes = byteLength(line) + 1;
      if (used + lineBytes > share) break;
      lines.push(line);
      used += lineBytes;
    }
    remaining -= used;
    const dataRows = Math.max(0, item.sheet.totalRows - 1);
    const included =
      lines.length >= dataRows
        ? "Semua baris data dimasukkan di bawah."
        : `Baris data yang dimasukkan di bawah: 1 sampai ${formatter.format(lines.length)} dari ${formatter.format(dataRows)}. Baris lain hanya tercermin dalam statistik.`;
    const table = lines.length
      ? `${headerLine}\n${lines.join("\n")}`
      : headerLine;
    sections.push(
      `## Sheet: ${item.sheet.name}\n\n${item.summary.replace("{{INCLUDED}}", included)}\n\n### Data\n\n${table}`,
    );
    metadataSheets.push({
      name: item.sheet.name.slice(0, 120),
      dataRows,
      columns: item.header.length,
      includedRows: lines.length,
    });
  });
  return {
    content: sections.join("\n\n"),
    metadata: { sheets: metadataSheets.slice(0, 50) },
  };
}
