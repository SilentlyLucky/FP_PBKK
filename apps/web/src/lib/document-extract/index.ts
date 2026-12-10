import {
  KnowledgeOperationError,
  MAX_KNOWLEDGE_SOURCE_BYTES,
} from "@promptlab/db";

import { extractDocx, extractEpub, extractOdt, extractPptx } from "./office";
import {
  detectDelimiter,
  parseDelimited,
  parseOds,
  parseXlsx,
  renderSpreadsheet,
} from "./spreadsheet";
import { htmlToText, jsonToText, rtfToText } from "./text-formats";
import { isZip, ZipArchive } from "./zip";

export const DOCUMENT_EXTRACTOR_VERSION = "promptlab-document-extract-v1";

export type ExtractedFormat =
  | "csv"
  | "tsv"
  | "xlsx"
  | "ods"
  | "docx"
  | "pptx"
  | "odt"
  | "odp"
  | "epub"
  | "html"
  | "rtf"
  | "json";

export interface ExtractedDocument {
  format: ExtractedFormat;
  content: string;
  metadata: Record<string, unknown>;
}

/** Binary or converted formats that may be larger than the text limit. */
export const CONVERTED_DOCUMENT_EXTENSIONS = [
  ".xlsx",
  ".xlsm",
  ".ods",
  ".docx",
  ".docm",
  ".pptx",
  ".odt",
  ".odp",
  ".epub",
  ".rtf",
] as const;

const LEGACY_FORMATS: Record<string, string> = {
  xls: ".xlsx",
  doc: ".docx",
  ppt: ".pptx",
};

const MIME_FORMATS: Record<string, ExtractedFormat> = {
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/epub+zip": "epub",
  "text/html": "html",
  "application/xhtml+xml": "html",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
  "application/json": "json",
};

const EXTENSION_FORMATS: Record<string, ExtractedFormat> = {
  csv: "csv",
  tsv: "tsv",
  tab: "tsv",
  xlsx: "xlsx",
  xlsm: "xlsx",
  ods: "ods",
  docx: "docx",
  docm: "docx",
  pptx: "pptx",
  odt: "odt",
  odp: "odp",
  epub: "epub",
  html: "html",
  htm: "html",
  xhtml: "html",
  rtf: "rtf",
  json: "json",
};

function extensionOf(name: string): string {
  return /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase() ?? "";
}

/** Returns the converter for a file, or null when it is read as plain text. */
export function documentFormatFor(
  name: string,
  mimeType: string,
): ExtractedFormat | null {
  const extension = extensionOf(name);
  const replacement = LEGACY_FORMATS[extension];
  if (replacement) {
    throw new KnowledgeOperationError(
      "SOURCE_CONTENT_INVALID",
      `Format lama .${extension} belum didukung. Simpan ulang sebagai ${replacement} lalu unggah lagi.`,
    );
  }
  return (
    EXTENSION_FORMATS[extension] ??
    MIME_FORMATS[mimeType.toLowerCase().split(";")[0]!.trim()] ??
    null
  );
}

export function isConvertedBinaryFormat(format: ExtractedFormat): boolean {
  return ["xlsx", "ods", "docx", "pptx", "odt", "odp", "epub"].includes(format);
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Spreadsheets exported from Excel on Windows are often Windows-1252.
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function ensureWithinLimit(
  document: ExtractedDocument,
  maxBytes: number,
): ExtractedDocument {
  const bytes = Buffer.byteLength(document.content, "utf8");
  if (!document.content.trim()) {
    throw new KnowledgeOperationError(
      "SOURCE_CONTENT_INVALID",
      "Dokumen tidak berisi teks yang dapat dibaca.",
    );
  }
  if (bytes > maxBytes) {
    throw new KnowledgeOperationError(
      "SOURCE_TOO_LARGE",
      `Teks hasil ekstraksi ${document.format.toUpperCase()} dibatasi ${maxBytes} byte. Pecah dokumen menjadi beberapa file.`,
      { limitBytes: maxBytes, actualBytes: bytes },
    );
  }
  return document;
}

/**
 * Converts a supported document to text for the knowledge index. Office and
 * OpenDocument files are read from their ZIP container in memory with size
 * limits; nothing is written to disk and no macros or external links run.
 */
export function extractDocument(input: {
  name: string;
  format: ExtractedFormat;
  bytes: Uint8Array;
  maxBytes?: number;
}): ExtractedDocument {
  const maxBytes = input.maxBytes ?? MAX_KNOWLEDGE_SOURCE_BYTES;
  const title = input.name.replace(/\.[^.]+$/u, "") || input.name;
  const base = {
    extractor: DOCUMENT_EXTRACTOR_VERSION,
    originalFormat: input.format,
  };
  if (isConvertedBinaryFormat(input.format) && !isZip(input.bytes)) {
    throw new KnowledgeOperationError(
      "SOURCE_CONTENT_INVALID",
      `File ${input.format.toUpperCase()} tidak valid atau rusak.`,
    );
  }
  switch (input.format) {
    case "csv":
    case "tsv": {
      const text = decodeUtf8(input.bytes);
      const delimiter = input.format === "tsv" ? "\t" : detectDelimiter(text);
      const sheet = parseDelimited(text, delimiter, title);
      const rendered = renderSpreadsheet(
        title,
        input.format.toUpperCase(),
        [sheet],
        maxBytes,
      );
      return ensureWithinLimit(
        {
          format: input.format,
          content: rendered.content,
          metadata: { ...base, ...rendered.metadata },
        },
        maxBytes,
      );
    }
    case "xlsx":
    case "ods": {
      const archive = new ZipArchive(input.bytes);
      const sheets =
        input.format === "xlsx" ? parseXlsx(archive) : parseOds(archive);
      const rendered = renderSpreadsheet(
        title,
        input.format.toUpperCase(),
        sheets,
        maxBytes,
      );
      return ensureWithinLimit(
        {
          format: input.format,
          content: rendered.content,
          metadata: { ...base, ...rendered.metadata },
        },
        maxBytes,
      );
    }
    case "docx":
    case "pptx":
    case "odt":
    case "odp":
    case "epub": {
      const archive = new ZipArchive(input.bytes);
      const body =
        input.format === "docx"
          ? extractDocx(archive)
          : input.format === "pptx"
            ? extractPptx(archive)
            : input.format === "epub"
              ? extractEpub(archive)
              : extractOdt(archive);
      return ensureWithinLimit(
        {
          format: input.format,
          content: `# ${title}\n\n${body}`,
          metadata: base,
        },
        maxBytes,
      );
    }
    case "html":
      return ensureWithinLimit(
        {
          format: "html",
          content: htmlToText(decodeUtf8(input.bytes)),
          metadata: base,
        },
        maxBytes,
      );
    case "rtf":
      return ensureWithinLimit(
        {
          format: "rtf",
          content: rtfToText(new TextDecoder("latin1").decode(input.bytes)),
          metadata: base,
        },
        maxBytes,
      );
    case "json":
      return ensureWithinLimit(
        {
          format: "json",
          content: jsonToText(decodeUtf8(input.bytes), maxBytes),
          metadata: base,
        },
        maxBytes,
      );
  }
}
