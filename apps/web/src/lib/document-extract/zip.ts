import { inflateRawSync } from "node:zlib";

import { KnowledgeOperationError } from "@promptlab/db";

/**
 * Minimal ZIP reader for Office Open XML, OpenDocument and EPUB containers.
 * Only reads the entries a converter asks for, enforces entry and total
 * uncompressed limits (zip bomb guard), and never touches the filesystem.
 */
export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 5_000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
};

interface CentralEntry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function invalid(message = "Arsip dokumen rusak atau tidak didukung."): never {
  throw new KnowledgeOperationError("SOURCE_CONTENT_INVALID", message);
}

export class ZipArchive {
  private readonly entries = new Map<string, CentralEntry>();
  private totalRead = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly limits: ZipLimits = DEFAULT_ZIP_LIMITS,
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // End of central directory: scan back over the optional comment.
    let eocd = -1;
    const minimum = Math.max(0, bytes.byteLength - 22 - 0xffff);
    for (let index = bytes.byteLength - 22; index >= minimum; index -= 1) {
      if (view.getUint32(index, true) === 0x06054b50) {
        eocd = index;
        break;
      }
    }
    if (eocd < 0) invalid();
    const count = view.getUint16(eocd + 10, true);
    const directoryOffset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || directoryOffset === 0xffffffff) {
      invalid("Arsip ZIP64 tidak didukung.");
    }
    if (count > limits.maxEntries) invalid("Arsip berisi terlalu banyak file.");
    let offset = directoryOffset;
    const decoder = new TextDecoder("utf-8");
    for (let index = 0; index < count; index += 1) {
      if (offset + 46 > bytes.byteLength) invalid();
      if (view.getUint32(offset, true) !== 0x02014b50) invalid();
      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);
      const name = decoder.decode(
        bytes.subarray(offset + 46, offset + 46 + nameLength),
      );
      this.entries.set(name, {
        name,
        method,
        flags,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  read(name: string): Uint8Array | null {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.flags & 0x1) invalid("Dokumen terenkripsi tidak didukung.");
    if (entry.uncompressedSize > this.limits.maxEntryBytes) {
      invalid("Isi dokumen terlalu besar setelah diekstrak.");
    }
    if (this.totalRead + entry.uncompressedSize > this.limits.maxTotalBytes) {
      invalid("Isi dokumen terlalu besar setelah diekstrak.");
    }
    const view = new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset,
      this.bytes.byteLength,
    );
    const local = entry.localHeaderOffset;
    if (local + 30 > this.bytes.byteLength) invalid();
    if (view.getUint32(local, true) !== 0x04034b50) invalid();
    const nameLength = view.getUint16(local + 26, true);
    const extraLength = view.getUint16(local + 28, true);
    const start = local + 30 + nameLength + extraLength;
    const end = start + entry.compressedSize;
    if (end > this.bytes.byteLength) invalid();
    const compressed = this.bytes.subarray(start, end);
    let output: Uint8Array;
    if (entry.method === 0) {
      output = compressed;
    } else if (entry.method === 8) {
      try {
        output = inflateRawSync(compressed, {
          maxOutputLength: Math.max(1, entry.uncompressedSize),
        });
      } catch {
        invalid();
      }
    } else {
      invalid("Metode kompresi arsip tidak didukung.");
    }
    if (output.byteLength !== entry.uncompressedSize) invalid();
    this.totalRead += output.byteLength;
    return output;
  }

  readText(name: string): string | null {
    const bytes = this.read(name);
    return bytes ? new TextDecoder("utf-8").decode(bytes) : null;
  }
}

export function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}
