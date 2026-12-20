import { describe, expect, it } from "vitest";
import {
  conversationCollectionUrl,
  conversationDateGroup,
  groupConversations,
  parsePins,
  pinStorageKey,
} from "./conversation-history";

const now = new Date(2026, 11, 21, 10, 0);
const at = (days: number) => new Date(2026, 11, 21 - days, 9, 0).toISOString();

describe("conversation history", () => {
  it("groups by calendar day", () => {
    expect(conversationDateGroup(at(0), now)).toBe("Hari ini");
    expect(conversationDateGroup(at(1), now)).toBe("Kemarin");
    expect(conversationDateGroup(at(6), now)).toBe("7 hari terakhir");
    expect(conversationDateGroup(at(7), now)).toBe("Sebelumnya");
    expect(conversationDateGroup("bukan tanggal", now)).toBe("Sebelumnya");
  });

  it("puts pinned conversations first and keeps the rest by date", () => {
    const groups = groupConversations(
      [
        { id: "a", updatedAt: at(0) },
        { id: "b", updatedAt: at(1) },
        { id: "c", updatedAt: at(9) },
      ],
      new Set(["c"]),
      now,
    );
    expect(
      groups.map((g) => [g.label, g.conversations.map((c) => c.id)]),
    ).toEqual([
      ["Disematkan", ["c"]],
      ["Hari ini", ["a"]],
      ["Kemarin", ["b"]],
      ["7 hari terakhir", []],
      ["Sebelumnya", []],
    ]);
  });

  it("reads pins defensively", () => {
    expect([...parsePins('["x",2,"y"]')]).toEqual(["x", "y"]);
    expect(parsePins("{rusak").size).toBe(0);
    expect(parsePins(null).size).toBe(0);
    expect(pinStorageKey("p1")).toBe("promptlab.pinned.p1");
  });

  it("encodes the project id in the collection URL", () => {
    expect(conversationCollectionUrl("a/b")).toBe(
      "/api/projects/a%2Fb/workspace/conversations",
    );
  });
});
