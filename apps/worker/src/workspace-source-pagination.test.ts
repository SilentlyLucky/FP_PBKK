import { describe, expect, it } from "vitest";

import { WorkspaceSourceCursorStore } from "./workspace-source-pagination.ts";

const binding = {
  runId: "run-1",
  selectedManifestHash: "manifest-1",
  chunkId: "chunk-1",
  sourceId: "source-1",
  documentVersionId: "version-1",
  documentVersion: 3,
  sourceChecksum: "checksum-1",
};

function store(
  options: ConstructorParameters<typeof WorkspaceSourceCursorStore>[2] = {},
) {
  let tokenNumber = 0;
  return new WorkspaceSourceCursorStore("run-1", "manifest-1", {
    ...options,
    tokenFactory: () =>
      `opaque-cursor-${String(++tokenNumber).padStart(8, "0")}`,
  });
}

describe("Workspace source cursor paging", () => {
  it("returns contiguous UTF-8 windows and a null next cursor exactly at end", () => {
    const text = "A漢🧪終".repeat(180);
    const cursorStore = store({ maxReads: 16, maxReadBytes: 4_096 });
    const pages: string[] = [];
    const spans: Array<[number, number]> = [];
    let cursor: string | null = null;
    let finalPage: ReturnType<typeof cursorStore.read> | null = null;

    do {
      const page = cursorStore.read({
        ...binding,
        text,
        cursor,
        maxBytes: 128,
      });
      pages.push(page.text);
      spans.push([page.startByte, page.endByte]);
      cursor = page.nextCursor;
      finalPage = page;
    } while (cursor !== null);

    expect(pages.join("")).toBe(text);
    expect(spans[0]?.[0]).toBe(0);
    expect(spans.at(-1)?.[1]).toBe(new TextEncoder().encode(text).byteLength);
    expect(
      spans.slice(1).every((span, index) => span[0] === spans[index]![1]),
    ).toBe(true);
    expect(finalPage).toMatchObject({
      hasMore: false,
      truncated: false,
      nextCursor: null,
    });
    expect(pages.every((page) => [...page].join("") === page)).toBe(true);
  });

  it("issues an opaque replay cursor so a compacted page can be reread", () => {
    const cursorStore = store({ maxReads: 4, maxReadBytes: 512 });
    const first = cursorStore.read({
      ...binding,
      text: "漢字🧪".repeat(40),
      maxBytes: 128,
    });
    const replay = cursorStore.read({
      ...binding,
      text: "漢字🧪".repeat(40),
      cursor: first.pageCursor,
      maxBytes: 128,
    });

    expect(first.pageCursor).not.toBe(String(first.startByte));
    expect(first.pageCursor.length).toBeGreaterThan(16);
    expect(first.nextCursor).not.toBeNull();
    expect(replay.startByte).toBe(first.startByte);
    expect(replay.endByte).toBe(first.endByte);
    expect(replay.text).toBe(first.text);
  });

  it("rejects unknown, tampered, cross-run, cross-source, and stale-version cursors", () => {
    const cursorStore = store();
    const first = cursorStore.read({
      ...binding,
      text: "source text ".repeat(100),
      maxBytes: 128,
    });
    const nextCursor = first.nextCursor!;

    expect(() =>
      cursorStore.read({
        ...binding,
        text: "source text ",
        cursor: `${nextCursor}x`,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        runId: "run-2",
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        chunkId: "chunk-2",
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        sourceId: "source-2",
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        documentVersionId: "version-2",
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        documentVersion: 4,
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
    expect(() =>
      cursorStore.read({
        ...binding,
        sourceChecksum: "changed",
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");

    const otherManifestStore = new WorkspaceSourceCursorStore(
      "run-1",
      "manifest-2",
    );
    expect(() =>
      otherManifestStore.read({
        ...binding,
        text: "source text ",
        cursor: nextCursor,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_CURSOR_INVALID");
  });

  it("caps requested bytes and fails closed after the per-run read budget", () => {
    const cursorStore = store({ maxReads: 1, maxReadBytes: 16 * 1024 });
    const page = cursorStore.read({
      ...binding,
      text: "x".repeat(20_000),
      maxBytes: 20_000,
    });

    expect(page.returnedBytes).toBe(8_192);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    expect(() =>
      cursorStore.read({
        ...binding,
        text: "x".repeat(20_000),
        cursor: page.nextCursor,
        maxBytes: 8_192,
      }),
    ).toThrow("WORKSPACE_CHAT_SOURCE_READ_BUDGET_EXCEEDED");
  });

  it("returns an empty final page without inventing a continuation", () => {
    const page = store().read({ ...binding, text: "", maxBytes: 128 });

    expect(page).toMatchObject({
      text: "",
      startByte: 0,
      endByte: 0,
      totalBytes: 0,
      hasMore: false,
      nextCursor: null,
    });
  });
});
