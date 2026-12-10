import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_CHUNKING_POLICY,
  splitKnowledgeText,
} from "./knowledge-chunking.js";

describe("structure-aware UTF-8 knowledge chunking", () => {
  it("keeps Indonesian facts, negation, headings, and paragraph boundaries", () => {
    const chunks = splitKnowledgeText(
      [
        "# Kebijakan Antrean",
        "",
        "Sistem memproses pekerjaan sesuai urutan FIFO.",
        "",
        "Jangan mengubah urutan antrean saat percobaan ulang.",
        "",
        "## Batas",
        "",
        "Pekerjaan yang sudah selesai tidak boleh dijalankan ulang.",
      ].join("\n"),
    );

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.map((chunk) => chunk.content).join("")).toContain(
      "tidak boleh dijalankan ulang",
    );
    expect(chunks.some((chunk) => chunk.heading?.includes("Kebijakan Antrean"))).toBe(
      true,
    );
    expect(chunks.some((chunk) => chunk.heading?.includes("Batas"))).toBe(true);
    expect(chunks.every((chunk) => chunk.heading?.includes("lines "))).toBe(true);
  });

  it("repeats table headers across bounded row groups and marks split provenance", () => {
    const rows = Array.from(
      { length: 100 },
      (_, index) =>
        "| " +
        String(index + 1) +
        " | layanan-" +
        index +
        " | gagal jika koneksi belum siap |",
    );
    const chunks = splitKnowledgeText(
      ["# Status Layanan", "", "| ID | Layanan | Kondisi |", "|---|---|---|", ...rows].join(
        "\n",
      ),
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk.content, "utf8") <= 3_600)).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.content.includes("| ID | Layanan | Kondisi |"))).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.content.includes("|---|---|---|"))).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.heading?.includes("table part "))).toBe(
      true,
    );
  });

  it("bounds oversized rows and records the row split", () => {
    const oversizedRow = "| 17 | " + "é".repeat(2_500) + " | fakta |";
    const chunks = splitKnowledgeText(
      ["| ID | Catatan |", "|---|---|", oversizedRow].join("\n"),
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk.content, "utf8") <= 3_600)).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.content.includes("| ID | Catatan |"))).toBe(
      true,
    );
    expect(chunks.some((chunk) => chunk.heading?.includes("table row line 3 part"))).toBe(
      true,
    );
  });

  it("keeps oversized code blocks fenced and bounded with part provenance", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const body = Array.from(
      { length: 180 },
      (_, index) => "const item" + index + " = 'nilai';\n",
    ).join("");
    const chunks = splitKnowledgeText(
      ["# Contoh", fence + "ts", body, fence].join("\n"),
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk.content, "utf8") <= 3_600)).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.content.includes(fence + "ts"))).toBe(true);
    expect(chunks.every((chunk) => chunk.content.trimEnd().endsWith(fence))).toBe(true);
    expect(chunks.every((chunk) => chunk.heading?.includes("code block part "))).toBe(
      true,
    );
  });

  it("uses a labeled byte budget rather than claiming tokenizer precision", () => {
    expect(KNOWLEDGE_CHUNKING_POLICY).toMatchObject({
      budgetUnit: "utf8_bytes",
      maxChunkBytes: 3_600,
      genericOverlapBytes: 0,
      accurateTokenizerAvailable: false,
    });
    const chunks = splitKnowledgeText("🧠".repeat(2_000));
    expect(chunks.every((chunk) => Buffer.byteLength(chunk.content, "utf8") <= 3_600)).toBe(
      true,
    );
  });
});
