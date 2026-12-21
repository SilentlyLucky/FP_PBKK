/**
 * Jejak kegiatan agen untuk ditampilkan di halaman Pengujian.
 *
 * Jejak dicatat dari hal yang sudah lewat di worker (panggilan model, event
 * solver, hasil sandbox). Tidak ada panggilan model tambahan, dan jejak tidak
 * pernah dimasukkan kembali ke prompt. Semua teks dipotong supaya ringan.
 */
import type { StreamChatRequest, StreamChatResult } from "./vllm-stream.ts";

export type TraceKind =
  | "router"
  | "policy"
  | "llm"
  | "tool"
  | "sandbox"
  | "verify"
  | "retrieve"
  | "decision"
  | "final";

export interface TraceStep {
  n: number;
  kind: TraceKind;
  title: string;
  input?: string;
  process?: string;
  output?: string;
  decision?: { choice: string; reason: string };
  tool?: { name: string; code?: string; result?: string };
  metrics?: {
    seconds: number;
    inputTokens: number | null;
    outputTokens: number | null;
    stop?: string;
    thinking?: boolean;
  };
}

export type TraceStepInput = Omit<TraceStep, "n">;

export const TRACE_MAX_STEPS = 40;
export const TRACE_MAX_BYTES = 60_000;
const CLIP = { input: 240, process: 220, output: 300, code: 600, result: 300 };

export function clip(value: unknown, max: number): string {
  const text = String(value ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return text.length > max
    ? `${text.slice(0, max).trimEnd()} (dipotong, total ${text.length} karakter)`
    : text;
}

const TITLES: Record<string, string> = {
  baseline: "Qwen menjawab langsung",
  A: "Menjawab langsung tanpa tool",
  B: "Menjawab dengan TIR (Tool-Integrated Reasoning)",
  C: "Menjawab ulang dengan TIR (Tool-Integrated Reasoning)",
  think: "Thinking penuh",
  rescue: "Ringkas jawaban dari sisa teks",
  direct: "Kandidat kode, jawab langsung",
  repair: "Kandidat kode, perbaikan",
  answer: "Menyusun jawaban",
  pahami_examples: "Mengambil contoh uji dari pesan",
};

export interface TraceSource {
  name: string;
  page: number | null;
  kind: "graph" | "chunk";
  quote: string;
}

const STRATEGY_NAME: Record<string, string> = {
  lexical: "leksikal (kata kunci)",
  graph: "GraphRAG (relasi entitas)",
  hybrid: "hybrid (leksikal + GraphRAG)",
  full_context: "konteks penuh",
  none: "tanpa pencarian",
};

const ATTEMPT_NAME: Record<string, string> = {
  A: "Jawab langsung",
  B: "TIR",
  C: "TIR (ulang)",
  think: "Thinking penuh",
};

function titleFor(label: string, request?: StreamChatRequest): string {
  if (label === "think" && request && request.maxTokens >= 30_000) {
    return request.maxTokens >= 60_000
      ? "Thinking penuh 60K"
      : "Kandidat kode, thinking 32K";
  }
  return TITLES[label] ?? label.replaceAll("_", " ");
}

export function describeSampling(input: {
  think: boolean;
  temperature?: number | undefined;
  topP?: number | undefined;
  maxTokens?: number | undefined;
  seed?: number | undefined;
  presencePenalty?: number | undefined;
  tools?: boolean;
}): string {
  const parts = [`thinking=${input.think ? "on" : "off"}`];
  if (input.temperature !== undefined) parts.push(`T=${input.temperature}`);
  if (input.topP !== undefined) parts.push(`top_p=${input.topP}`);
  if (input.presencePenalty !== undefined)
    parts.push(`presence=${input.presencePenalty}`);
  if (input.maxTokens !== undefined) parts.push(`max=${input.maxTokens}`);
  if (input.seed !== undefined) parts.push(`seed=${input.seed}`);
  if (input.tools) parts.push("tools=run_python");
  return clip(parts.join(" "), CLIP.process);
}

function lastMessagePreview(
  messages: readonly { role: string; content?: string | null }[],
): string {
  const last = messages.at(-1);
  const total = messages.reduce(
    (sum, message) => sum + (message.content?.length ?? 0),
    0,
  );
  return `${last?.role ?? "user"}: ${clip(last?.content ?? "", CLIP.input)} (${messages.length} pesan, ${total} karakter)`;
}

const ROUTE_REASON: Record<string, string> = {
  math: "soal hitungan, jawabannya diverifikasi silang",
  code: "permintaan kode, hasilnya diuji di sandbox bila bahasanya didukung",
  doc_qa: "pertanyaan atas dokumen, bukti dicari dulu",
  chat: "percakapan umum, dijawab langsung",
};

const VERDICT_REASON: Record<string, string> = {
  "suara valid": "dua jawaban selesai yang sama",
  think: "thinking selesai tanpa terpotong",
  "think terpotong": "thinking terpotong, jawaban diambil dari sisa teks",
  mayoritas: "mayoritas jawaban",
  A: "tidak ada pemenang lain, jawaban A dipakai",
};

type Payload = Record<string, unknown>;
const text = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export class TraceRecorder {
  readonly steps: TraceStep[] = [];
  dropped = 0;
  private bytes = 0;
  private router: TraceStep["metrics"] | null = null;
  private readonly onStep: ((step: TraceStep) => Promise<void>) | undefined;

  constructor(onStep?: (step: TraceStep) => Promise<void>) {
    this.onStep = onStep;
  }

  /** Mencatat satu langkah. Kegagalan pencatatan tidak boleh mengganggu run. */
  async add(input: TraceStepInput): Promise<void> {
    try {
      const step: TraceStep = { n: this.steps.length + 1, ...input };
      const size = JSON.stringify(step).length;
      if (
        this.steps.length >= TRACE_MAX_STEPS ||
        this.bytes + size > TRACE_MAX_BYTES
      ) {
        this.dropped += 1;
        return;
      }
      this.bytes += size;
      this.steps.push(step);
      await this.onStep?.(step);
    } catch {
      // Jejak hanya tampilan, run tetap lanjut.
    }
  }

  /** Panggilan lewat klien stream (solver dan baseline). */
  async llm(
    label: string,
    request: StreamChatRequest,
    call: StreamChatResult,
  ): Promise<void> {
    const calls = call.toolCalls[0];
    const output = calls
      ? `tool_call ${calls.function.name}(${clip(calls.function.arguments, 120)})`
      : call.content.trim()
        ? clip(call.content, CLIP.output)
        : "(kosong)";
    await this.add({
      kind: "llm",
      title: titleFor(label, request),
      input: lastMessagePreview(request.messages),
      process: describeSampling({
        think: request.think,
        temperature: request.temperature,
        topP: request.topP,
        maxTokens: request.maxTokens,
        seed: request.seed,
        presencePenalty: request.presencePenalty,
        tools: Boolean(request.tools?.length),
      }),
      output,
      metrics: {
        seconds: Math.round(call.seconds * 10) / 10,
        inputTokens: call.promptTokens,
        outputTokens: call.outTokens,
        stop: call.stop,
        thinking: request.think,
      },
    });
  }

  /** Panggilan lewat provider biasa (Pahami dan jawaban dokumen atau chat). */
  async completion(input: {
    stage: string;
    messages: readonly { role: string; content?: string | null }[];
    answer: string;
    seconds: number;
    inputTokens: number | null;
    outputTokens: number | null;
    thinking: boolean;
    sampling: string;
  }): Promise<void> {
    const metrics = {
      seconds: Math.round(input.seconds * 10) / 10,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      stop: "done",
      thinking: input.thinking,
    };
    if (input.stage === "pahami") {
      // Menjadi bagian dari langkah Router, dibuat saat spesifikasi tersusun.
      this.router = metrics;
      return;
    }
    await this.add({
      kind: "llm",
      title: titleFor(input.stage),
      input: lastMessagePreview(input.messages),
      process: input.sampling,
      output: clip(input.answer, CLIP.output) || "(kosong)",
      metrics,
    });
  }

  async retrieve(input: {
    queries: readonly string[];
    found: number;
    strategy: string;
    requestedStrategy?: string | undefined;
    fallbackReason?: string | null | undefined;
    sources?: readonly TraceSource[] | undefined;
  }): Promise<void> {
    const sources = input.sources ?? [];
    const documents = new Set(sources.map((item) => item.name));
    const lines = sources.slice(0, 6).map((item) => {
      const place = item.page !== null ? `, hal. ${item.page}` : "";
      const kind = item.kind === "graph" ? "relasi graf" : "potongan teks";
      const quote = item.quote ? `: "${clip(item.quote, 90)}"` : "";
      return `• ${clip(item.name, 60)}${place} (${kind})${quote}`;
    });
    const hidden = sources.length - lines.length;
    if (hidden > 0) lines.push(`• dan ${hidden} bukti lain`);
    const strategy = STRATEGY_NAME[input.strategy] ?? input.strategy;
    const switched =
      input.requestedStrategy &&
      input.requestedStrategy !== "auto" &&
      input.requestedStrategy !== input.strategy
        ? ` (diminta ${STRATEGY_NAME[input.requestedStrategy] ?? input.requestedStrategy}, beralih karena ${clip(input.fallbackReason ?? "tidak tersedia", 80)})`
        : "";
    await this.add({
      kind: "retrieve",
      title: "Cari bukti di dokumen",
      input: clip(input.queries.map((q) => `"${q}"`).join(", "), CLIP.input),
      process: `tool search_knowledge, strategi ${strategy}${switched}`,
      output: lines.length
        ? `${input.found} bukti dari ${documents.size} dokumen\n${lines.join("\n")}`
        : `${input.found} bukti ditemukan`,
    });
  }

  /** Event solver dan router. Fase tanpa makna bagi pembaca diabaikan. */
  async event(phase: string, payload: Payload): Promise<void> {
    if (phase === "task_spec") return this.taskSpec(payload);
    if (phase === "solving") return this.solving(payload);
    if (phase === "math_tool") return this.mathTool(payload);
    if (phase === "math_verdict") return this.mathVerdict(payload);
    if (phase === "code_attempt") return this.codeAttempt(payload);
    if (phase === "code_verdict") {
      const badge = text(payload.badge) ?? "Selesai";
      const passed = num(payload.passed);
      const total = num(payload.total);
      await this.add({
        kind: "decision",
        title: "Putusan kode",
        input: `${num(payload.trials) ?? 0} kandidat diuji`,
        process: "Aturan v4 (tanpa LLM)",
        output:
          passed !== null && total !== null
            ? `${passed}/${total} tes lolos pada kandidat terakhir`
            : "Kode tidak dijalankan",
        decision: {
          choice: badge,
          reason:
            badge === "Lolos contoh"
              ? "kandidat lolos semua contoh dari pesan"
              : badge === "Tidak dieksekusi"
                ? "bahasa atau sandbox tidak mendukung eksekusi"
                : "belum ada kandidat yang lolos penuh",
        },
      });
      return;
    }
    if (phase === "sandbox_unavailable") {
      await this.add({
        kind: "decision",
        title: "Sandbox tidak dipakai",
        process: "Pemeriksaan kemampuan sandbox",
        output: clip(payload.summary, CLIP.output),
        decision: {
          choice: "Kode tidak dijalankan",
          reason: "sandbox tidak tersedia atau bahasanya belum didukung",
        },
      });
    }
  }

  private async taskSpec(payload: Payload): Promise<void> {
    const route = text(payload.route) ?? "chat";
    const programLanguage = text(payload.programLanguage);
    const tests = num(payload.testCount) ?? 0;
    const fallback = payload.specSource === "fallback";
    const requestLength = num(payload.requestLength);
    const request = clip(payload.request, CLIP.input);
    const confidence = num(payload.confidence);
    const detail = [
      `route=${route}`,
      `difficulty=${text(payload.difficulty) ?? "-"}`,
      confidence !== null ? `confidence=${confidence}` : null,
      `lang=${text(payload.language) ?? "-"}`,
      text(payload.answerFormat)
        ? `format=${clip(payload.answerFormat, 60)}`
        : null,
      route === "code" && programLanguage && programLanguage !== "none"
        ? `kode=${programLanguage}, ${tests} tes`
        : null,
      payload.needsDocuments === true ? "perlu dokumen" : null,
    ].filter(Boolean);
    await this.add({
      kind: "router",
      title: "Router Pahami",
      input:
        requestLength !== null && requestLength > request.length
          ? `${request} (total ${requestLength} karakter)`
          : request,
      process: fallback
        ? "Router tidak memberi JSON valid, memakai jalur aman"
        : "Qwen non-thinking, JSON schema dipaksa, T=0.2, max 1200 token",
      output: detail.join("  "),
      decision: {
        choice: `Jalur ${route}`,
        reason: ROUTE_REASON[route] ?? "jalur umum",
      },
      ...(this.router ? { metrics: this.router } : {}),
    });
    this.router = null;
  }

  private async solving(payload: Payload): Promise<void> {
    const route = text(payload.route);
    if (route === "math") {
      const mode = text(payload.mode);
      await this.add({
        kind: "policy",
        title: "Pilih strategi solver",
        input: `route=math, cara menjawab=${mode ?? "auto"}`,
        process: "Aturan v4 hybrid (tanpa LLM)",
        output:
          mode === "thinking"
            ? "Thinking penuh 60K langsung, tanpa percobaan lain"
            : [
                "1. Jawab langsung, maks 8192 token",
                "2. TIR (Tool-Integrated Reasoning): Qwen bernalar sambil menjalankan kode Python, maks 4 run",
                "3. TIR sekali lagi, kalau dua jawaban pertama beda",
                "4. Thinking 60K, kalau belum ada dua jawaban selesai yang sama",
              ].join("\n"),
        decision: {
          choice: mode === "thinking" ? "Thinking penuh" : "Hybrid",
          reason:
            mode === "thinking"
              ? "dipilih pengguna"
              : "dua cara berbeda saling memverifikasi",
        },
      });
      return;
    }
    if (route === "code") {
      const language = text(payload.programLanguage) ?? "python";
      const tests = num(payload.testCount) ?? 0;
      const executable = payload.executable === true;
      await this.add({
        kind: "policy",
        title: "Pilih strategi solver",
        input: `route=code, bahasa=${language}, ${tests} tes dari pesan`,
        process: "Aturan v4 (tanpa LLM)",
        output: executable
          ? "Kandidat thinking 32K, uji contoh. Bila gagal, jawab langsung 8K lalu perbaikan 8K"
          : "Satu kandidat thinking, tanpa eksekusi",
        decision: {
          choice: executable ? "Tulis lalu uji" : "Tulis tanpa uji",
          reason: executable
            ? "bahasa didukung sandbox dan contoh uji tersedia"
            : "bahasa ini tidak dijalankan di sandbox",
        },
      });
    }
  }

  private async mathTool(payload: Payload): Promise<void> {
    await this.add({
      kind: "tool",
      title: "TIR: menjalankan kode Python untuk menghitung",
      input: `Kode Python yang ditulis Qwen (run ke-${num(payload.execs) ?? 1} dari maks 4)`,
      process:
        "Dijalankan lewat tool run_python di sandbox terisolasi, tanpa jaringan. Hasilnya dikembalikan ke Qwen",
      output:
        payload.ok === true ? "Berhasil dijalankan" : "Error saat dijalankan",
      tool: {
        name: "run_python",
        ...(text(payload.code) ? { code: clip(payload.code, CLIP.code) } : {}),
        ...(text(payload.output)
          ? { result: clip(payload.output, CLIP.result) }
          : {}),
      },
    });
  }

  private async mathVerdict(payload: Payload): Promise<void> {
    const votes = Array.isArray(payload.votes) ? payload.votes : [];
    const line = votes
      .map((item) => {
        const vote = item as Payload;
        return `${ATTEMPT_NAME[text(vote.name) ?? ""] ?? text(vote.name) ?? "?"}=${text(vote.answer) ?? "-"}${vote.cut === true ? " (terpotong)" : ""}`;
      })
      .join(", ");
    const source = text(payload.source) ?? "";
    await this.add({
      kind: "verify",
      title: "Verifikasi jawaban",
      input: line || `${num(payload.attempts) ?? 0} percobaan`,
      process:
        "math-verify di sandbox. Hanya jawaban yang selesai ikut memilih",
      output: `jawaban=${text(payload.answer) ?? "-"}  sumber=${source}`,
      decision: {
        choice: text(payload.badge) ?? "Selesai",
        reason: VERDICT_REASON[source] ?? "aturan pemilihan v4",
      },
    });
  }

  private async codeAttempt(payload: Payload): Promise<void> {
    if (payload.status !== "completed" || payload.ok === null) return;
    const ok = payload.ok === true;
    const passed = num(payload.passed);
    const total = num(payload.total);
    const code = text(payload.code);
    await this.add({
      kind: "sandbox",
      title: `Uji sandbox (${text(payload.language) ?? "python"})`,
      input: `kandidat ${text(payload.mode) ?? ""}, ${code ? code.length : 0} karakter kode`,
      process:
        "Kompilasi lalu jalankan tes contoh, batas waktu dan memori dikunci",
      output:
        passed !== null && total !== null
          ? `${passed}/${total} tes lolos`
          : ok
            ? "lolos"
            : "gagal",
      tool: {
        name: "sandbox /check",
        ...(code ? { code: clip(code, CLIP.code) } : {}),
        ...(text(payload.feedback)
          ? { result: clip(payload.feedback, CLIP.result) }
          : {}),
      },
      decision: ok
        ? { choice: "Berhenti", reason: "semua contoh dari pesan lolos" }
        : {
            choice: "Lanjut ke langkah berikutnya",
            reason:
              payload.cut === true
                ? "kandidat terpotong sebelum selesai"
                : "contoh dari pesan belum lolos semua",
          },
    });
  }

  async final(input: {
    answer: string;
    seconds: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    badge: string | null;
  }): Promise<void> {
    await this.add({
      kind: "final",
      title: "Jawaban akhir",
      input: `${input.calls} panggilan model`,
      process: "Jejak dicatat dari hasil yang sudah ada, 0 token LLM tambahan",
      output: clip(input.answer, CLIP.output),
      metrics: {
        seconds: Math.round(input.seconds * 10) / 10,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
      },
      ...(input.badge
        ? {
            decision: {
              choice: input.badge,
              reason: "lencana dari putusan solver",
            },
          }
        : {}),
    });
  }
}
