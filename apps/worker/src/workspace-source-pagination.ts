import { randomBytes } from "node:crypto";

import {
  WORKSPACE_SOURCE_READ_DEFAULT_BYTES,
  WORKSPACE_SOURCE_READ_MAX_BYTES,
} from "@promptlab/contracts";
import { WORKSPACE_CHAT_MAX_SOURCE_READS } from "@promptlab/agent";

const encoder = new TextEncoder();

export const WORKSPACE_CHAT_MAX_SOURCE_READ_BYTES = 32 * 1024;
const MAX_CURSOR_STATES_PER_RUN = 34;

export interface WorkspaceSourceCursorBinding {
  runId: string;
  selectedManifestHash: string;
  chunkId: string;
  sourceId: string;
  documentVersionId: string;
  documentVersion: number;
  sourceChecksum: string;
}

interface WorkspaceSourceCursorState extends WorkspaceSourceCursorBinding {
  byteOffset: number;
}

export interface WorkspaceSourcePage {
  text: string;
  startByte: number;
  endByte: number;
  totalBytes: number;
  returnedBytes: number;
  maxBytes: number;
  truncated: boolean;
  hasMore: boolean;
  pageCursor: string;
  nextCursor: string | null;
}

export interface WorkspaceSourceCursorStoreOptions {
  maxReads?: number;
  maxReadBytes?: number;
  tokenFactory?: () => string;
}

/**
 * Holds opaque page cursors for one active Workspace run. Cursor values never
 * encode offsets or source IDs; every use is checked against the full frozen
 * binding supplied by the worker.
 */
export class WorkspaceSourceCursorStore {
  private readonly cursors = new Map<string, WorkspaceSourceCursorState>();
  private readonly tokenFactory: () => string;
  private readonly maxCursorStates: number;
  private readCount = 0;
  private returnedBytes = 0;

  constructor(
    private readonly runId: string,
    private readonly selectedManifestHash: string,
    private readonly options: WorkspaceSourceCursorStoreOptions = {},
  ) {
    this.tokenFactory = options.tokenFactory ?? createOpaqueToken;
    this.maxCursorStates = Math.min(
      MAX_CURSOR_STATES_PER_RUN,
      2 * (options.maxReads ?? WORKSPACE_CHAT_MAX_SOURCE_READS) + 2,
    );
  }

  read(
    input: WorkspaceSourceCursorBinding & {
      text: string;
      cursor?: string | null;
      maxBytes?: number;
    },
  ): WorkspaceSourcePage {
    const binding: WorkspaceSourceCursorBinding = {
      runId: input.runId,
      selectedManifestHash: input.selectedManifestHash,
      chunkId: input.chunkId,
      sourceId: input.sourceId,
      documentVersionId: input.documentVersionId,
      documentVersion: input.documentVersion,
      sourceChecksum: input.sourceChecksum,
    };
    this.assertBinding(binding);

    const cursorState = input.cursor ? this.cursors.get(input.cursor) : null;
    if (input.cursor && (!cursorState || !sameBinding(cursorState, binding))) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    }
    const startByte = cursorState?.byteOffset ?? 0;
    const totalBytes = encoder.encode(input.text).byteLength;
    if (startByte > totalBytes || !isUtf8Boundary(input.text, startByte)) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    }

    const maxReads = this.options.maxReads ?? WORKSPACE_CHAT_MAX_SOURCE_READS;
    const maxReadBytes =
      this.options.maxReadBytes ?? WORKSPACE_CHAT_MAX_SOURCE_READ_BYTES;
    if (this.readCount >= maxReads) {
      throw new Error("WORKSPACE_CHAT_SOURCE_READ_BUDGET_EXCEEDED");
    }
    const remainingBytes = maxReadBytes - this.returnedBytes;
    if (remainingBytes <= 0) {
      throw new Error("WORKSPACE_CHAT_SOURCE_READ_BUDGET_EXCEEDED");
    }

    const requestedBytes =
      input.maxBytes ?? WORKSPACE_SOURCE_READ_DEFAULT_BYTES;
    if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1) {
      throw new Error("WORKSPACE_CHAT_SOURCE_READ_BUDGET_EXCEEDED");
    }
    const pageBudget = Math.min(
      requestedBytes,
      WORKSPACE_SOURCE_READ_MAX_BYTES,
      remainingBytes,
    );
    const page = sliceUtf8Window(input.text, startByte, pageBudget);
    const hasMore = page.endByte < totalBytes;
    const state: WorkspaceSourceCursorState = {
      ...binding,
      byteOffset: startByte,
    };
    const pageCursor = this.issueCursor(state);
    const nextCursor = hasMore
      ? this.issueCursor({ ...state, byteOffset: page.endByte })
      : null;

    this.readCount += 1;
    this.returnedBytes += page.returnedBytes;

    return {
      ...page,
      totalBytes,
      maxBytes: pageBudget,
      truncated: hasMore,
      hasMore,
      pageCursor,
      nextCursor,
    };
  }

  get readsUsed(): number {
    return this.readCount;
  }

  get bytesReturned(): number {
    return this.returnedBytes;
  }

  private assertBinding(binding: WorkspaceSourceCursorBinding): void {
    if (
      binding.runId !== this.runId ||
      binding.selectedManifestHash !== this.selectedManifestHash
    ) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    }
  }

  private issueCursor(state: WorkspaceSourceCursorState): string {
    if (this.cursors.size >= this.maxCursorStates) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_BUDGET_EXCEEDED");
    }
    const cursor = this.tokenFactory();
    if (cursor.length < 16 || cursor.length > 128 || this.cursors.has(cursor)) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_BUDGET_EXCEEDED");
    }
    this.cursors.set(cursor, { ...state });
    return cursor;
  }
}

function sliceUtf8Window(
  text: string,
  startByte: number,
  maximumBytes: number,
): Omit<
  WorkspaceSourcePage,
  | "totalBytes"
  | "maxBytes"
  | "truncated"
  | "hasMore"
  | "pageCursor"
  | "nextCursor"
> {
  let offset = 0;
  let index = 0;
  while (index < text.length && offset < startByte) {
    const codePoint = String.fromCodePoint(text.codePointAt(index)!);
    const bytes = encoder.encode(codePoint).byteLength;
    if (offset + bytes > startByte) {
      throw new Error("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    }
    offset += bytes;
    index += codePoint.length;
  }

  let pageText = "";
  let returnedBytes = 0;
  while (index < text.length) {
    const codePoint = String.fromCodePoint(text.codePointAt(index)!);
    const bytes = encoder.encode(codePoint).byteLength;
    if (returnedBytes + bytes > maximumBytes) break;
    pageText += codePoint;
    returnedBytes += bytes;
    offset += bytes;
    index += codePoint.length;
  }

  return {
    text: pageText,
    startByte,
    endByte: offset,
    returnedBytes,
  };
}

function isUtf8Boundary(text: string, targetByte: number): boolean {
  if (targetByte === 0) return true;
  let bytes = 0;
  for (const codePoint of text) {
    bytes += encoder.encode(codePoint).byteLength;
    if (bytes === targetByte) return true;
    if (bytes > targetByte) return false;
  }
  return bytes === targetByte;
}

function sameBinding(
  left: WorkspaceSourceCursorBinding,
  right: WorkspaceSourceCursorBinding,
): boolean {
  return (
    left.runId === right.runId &&
    left.selectedManifestHash === right.selectedManifestHash &&
    left.chunkId === right.chunkId &&
    left.sourceId === right.sourceId &&
    left.documentVersionId === right.documentVersionId &&
    left.documentVersion === right.documentVersion &&
    left.sourceChecksum === right.sourceChecksum
  );
}

function createOpaqueToken(): string {
  return randomBytes(24).toString("base64url");
}
