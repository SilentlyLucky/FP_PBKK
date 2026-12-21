import { describe, expect, it } from "vitest";

import {
  clip,
  describeSampling,
  TRACE_MAX_STEPS,
  TraceRecorder,
} from "./workspace-trace.ts";

describe("clip", () => {
  it("memotong dan menyebut panjang aslinya", () => {
    expect(clip("a".repeat(500), 10)).toBe(
      "aaaaaaaaaa (dipotong, total 500 karakter)",
    );
    expect(clip("pendek", 10)).toBe("pendek");
    expect(clip(null, 10)).toBe("");
  });
});

describe("TraceRecorder", () => {
  it("menggabungkan metrik Pahami ke langkah Router", async () => {
    const seen: number[] = [];
    const trace = new TraceRecorder(async (step) => {
      seen.push(step.n);
    });
    await trace.completion({
      stage: "pahami",
      messages: [{ role: "user", content: "soal" }],
      answer: "{}",
      seconds: 3.14,
      inputTokens: 640,
      outputTokens: 210,
      thinking: false,
      sampling: "x",
    });
    expect(trace.steps).toHaveLength(0);
    await trace.event("task_spec", {
      route: "math",
      difficulty: "hard",
      confidence: 0.9,
      language: "indonesian",
      request: "Berapa 2+2?",
      requestLength: 11,
    });
    expect(trace.steps).toHaveLength(1);
    expect(trace.steps[0]).toMatchObject({
      kind: "router",
      decision: { choice: "Jalur math" },
      metrics: { seconds: 3.1, inputTokens: 640, outputTokens: 210 },
    });
    expect(trace.steps[0]!.output).toContain("route=math");
    expect(seen).toEqual([1]);
  });

  it("langkah tool membawa kode dan hasil yang dipotong", async () => {
    const trace = new TraceRecorder();
    await trace.event("math_tool", {
      attempt: "B",
      ok: true,
      execs: 1,
      code: "print(681)",
      output: "681",
    });
    expect(trace.steps[0]!.tool).toEqual({
      name: "run_python",
      code: "print(681)",
      result: "681",
    });
  });

  it("pencarian bukti menyebut dokumen, halaman, dan metodenya", async () => {
    const trace = new TraceRecorder();
    await trace.retrieve({
      queries: ["batas SKS"],
      found: 2,
      strategy: "hybrid",
      requestedStrategy: "graph",
      fallbackReason: "graf belum siap",
      sources: [
        {
          name: "Panduan Akademik.pdf",
          page: 12,
          kind: "chunk",
          quote: "Maksimum 24 SKS",
        },
        { name: "Peraturan Rektor.pdf", page: null, kind: "graph", quote: "" },
      ],
    });
    const step = trace.steps[0];
    expect(step?.output).toContain("2 bukti dari 2 dokumen");
    expect(step?.output).toContain(
      'Panduan Akademik.pdf, hal. 12 (potongan teks): "Maksimum 24 SKS"',
    );
    expect(step?.output).toContain("Peraturan Rektor.pdf (relasi graf)");
    expect(step?.process).toContain("hybrid (leksikal + GraphRAG)");
    expect(step?.process).toContain("beralih karena graf belum siap");
  });

  it("verifikasi menampilkan suara tiap percobaan", async () => {
    const trace = new TraceRecorder();
    await trace.event("math_verdict", {
      badge: "Terverifikasi",
      source: "suara valid",
      answer: "681",
      attempts: 2,
      votes: [
        { name: "A", answer: "681", cut: false },
        { name: "B", answer: "681", cut: false },
      ],
    });
    expect(trace.steps[0]).toMatchObject({
      kind: "verify",
      input: "Jawab langsung=681, TIR=681",
      decision: { choice: "Terverifikasi" },
    });
  });

  it("uji sandbox yang gagal memutuskan lanjut", async () => {
    const trace = new TraceRecorder();
    await trace.event("code_attempt", {
      mode: "think",
      status: "completed",
      ok: false,
      passed: 1,
      total: 2,
      cut: false,
      language: "cpp",
      code: "int main(){}",
      feedback: "tes 2: harapan 15 hasil 14",
    });
    expect(trace.steps[0]).toMatchObject({
      kind: "sandbox",
      output: "1/2 tes lolos",
      decision: { choice: "Lanjut ke langkah berikutnya" },
    });
  });

  it("batas langkah dijaga dan kegagalan callback tidak melempar", async () => {
    const trace = new TraceRecorder(async () => {
      throw new Error("db");
    });
    for (let i = 0; i < TRACE_MAX_STEPS + 5; i += 1)
      await trace.add({ kind: "llm", title: `s${i}` });
    expect(trace.dropped).toBe(5);
  });

  it("deskripsi parameter teknis", () => {
    expect(
      describeSampling({
        think: false,
        temperature: 0.7,
        topP: 0.8,
        maxTokens: 8192,
        seed: 1000,
        presencePenalty: 1.5,
      }),
    ).toBe("thinking=off T=0.7 top_p=0.8 presence=1.5 max=8192 seed=1000");
  });
});
