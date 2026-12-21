/** Helper murni untuk halaman perbandingan Qwen saja melawan agen. */

export interface ComparisonCall {
  label: string;
  inputTokens: number | null;
  outputTokens: number | null;
  seconds: number;
  stop: string;
  thinking: boolean;
}

export interface ComparisonMetrics {
  elapsedMs: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  calls: ComparisonCall[];
}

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
  input: string | null;
  process: string | null;
  output: string | null;
  decision: { choice: string; reason: string } | null;
  tool: { name: string; code: string | null; result: string | null } | null;
  metrics: {
    seconds: number;
    inputTokens: number | null;
    outputTokens: number | null;
    stop: string | null;
    thinking: boolean;
  } | null;
}

const TRACE_KINDS = new Set<string>([
  "router",
  "policy",
  "llm",
  "tool",
  "sandbox",
  "verify",
  "retrieve",
  "decision",
  "final",
]);

const clipText = (value: unknown, max: number): string | null =>
  typeof value === "string" && value ? value.slice(0, max) : null;

/** Satu langkah jejak dari server. Isi dipotong lagi sebagai pagar tampilan. */
export function parseTraceStep(value: unknown): TraceStep | null {
  const step = record(value);
  if (
    !step ||
    typeof step.n !== "number" ||
    typeof step.title !== "string" ||
    typeof step.kind !== "string" ||
    !TRACE_KINDS.has(step.kind)
  )
    return null;
  const decision = record(step.decision);
  const tool = record(step.tool);
  const metrics = record(step.metrics);
  return {
    n: step.n,
    kind: step.kind as TraceKind,
    title: step.title.slice(0, 120),
    input: clipText(step.input, 400),
    process: clipText(step.process, 300),
    output: clipText(step.output, 450),
    decision:
      decision &&
      typeof decision.choice === "string" &&
      typeof decision.reason === "string"
        ? {
            choice: decision.choice.slice(0, 80),
            reason: decision.reason.slice(0, 240),
          }
        : null,
    tool:
      tool && typeof tool.name === "string"
        ? {
            name: tool.name.slice(0, 60),
            code: clipText(tool.code, 800),
            result: clipText(tool.result, 450),
          }
        : null,
    metrics: metrics
      ? {
          seconds: number(metrics.seconds) ?? 0,
          inputTokens: number(metrics.inputTokens),
          outputTokens: number(metrics.outputTokens),
          stop: typeof metrics.stop === "string" ? metrics.stop : null,
          thinking: metrics.thinking === true,
        }
      : null,
  };
}

export function parseTrace(value: unknown): TraceStep[] {
  const trace = record(value);
  if (!trace || !Array.isArray(trace.steps)) return [];
  return trace.steps.flatMap((item) => {
    const step = parseTraceStep(item);
    return step ? [step] : [];
  });
}

export interface ComparisonResult {
  trace: TraceStep[];
  text: string;
  engine: "agent" | "baseline";
  metrics: ComparisonMetrics | null;
  badge: string | null;
  kind: "math" | "code" | null;
  route: string | null;
  difficulty: string | null;
  thinking: boolean;
}

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function parseCalls(value: unknown): ComparisonCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const call = record(item);
    if (!call || typeof call.label !== "string") return [];
    return [
      {
        label: call.label,
        inputTokens: number(call.inputTokens),
        outputTokens: number(call.outputTokens),
        seconds: number(call.seconds) ?? 0,
        stop: typeof call.stop === "string" ? call.stop : "done",
        thinking: call.thinking === true,
      },
    ];
  });
}

/** Membaca payload run.completed dari workspace chat. Null bila bukan hasil. */
export function parseComparisonResult(
  payload: unknown,
): ComparisonResult | null {
  const root = record(payload);
  const chat = record(root?.workspaceChat);
  if (!root || typeof root.text !== "string") return null;
  const metrics = record(chat?.metrics);
  const solver = record(chat?.solver);
  const spec = record(chat?.taskSpec);
  const elapsed = number(metrics?.elapsedMs);
  return {
    trace: parseTrace(chat?.activityTrace),
    text: root.text,
    engine: chat?.engine === "baseline" ? "baseline" : "agent",
    metrics:
      metrics && elapsed !== null
        ? {
            elapsedMs: elapsed,
            modelCalls: number(metrics.modelCalls) ?? 0,
            inputTokens: number(metrics.inputTokens) ?? 0,
            outputTokens: number(metrics.outputTokens) ?? 0,
            calls: parseCalls(metrics.calls),
          }
        : null,
    badge: typeof solver?.badge === "string" ? solver.badge : null,
    kind:
      solver?.kind === "math" || solver?.kind === "code" ? solver.kind : null,
    route: typeof spec?.route === "string" ? spec.route : null,
    difficulty: typeof spec?.difficulty === "string" ? spec.difficulty : null,
    thinking: chat?.thinking === true,
  };
}

const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("id-ID");

export function formatCount(value: number | null): string {
  return value === null ? "tidak tersedia" : whole.format(Math.round(value));
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} md`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${decimal.format(seconds)} dtk`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return rest === 60
    ? `${minutes + 1} mnt`
    : `${minutes} mnt ${String(rest).padStart(2, "0")} dtk`;
}

export interface Delta {
  /** Kalimat pendek, mis. "2,3x lebih lama dari baseline". */
  label: string;
  tone: "same" | "more" | "less" | "none";
}

/**
 * Membandingkan nilai agen dengan baseline. `more` dan `less` hanya arah angka,
 * bukan penilaian baik atau buruk. Kata `moreWord` dan `lessWord` dipilih per
 * metrik (lebih lama, lebih banyak).
 */
export function compareToBaseline(
  agent: number | null,
  baseline: number | null,
  moreWord: string,
  lessWord: string,
): Delta {
  if (agent === null || baseline === null || baseline <= 0)
    return { label: "Pembanding tidak tersedia", tone: "none" };
  const ratio = agent / baseline;
  if (Math.abs(ratio - 1) < 0.05)
    return { label: "Hampir sama dengan baseline", tone: "same" };
  if (ratio > 1)
    return {
      label: `${decimal.format(ratio)}x ${moreWord} dari baseline`,
      tone: "more",
    };
  return {
    label: `${decimal.format(1 / ratio)}x ${lessWord} dari baseline`,
    tone: "less",
  };
}

/** Nama tahap model yang ramah dibaca. */
export function callLabel(label: string): string {
  const known: Record<string, string> = {
    baseline: "Qwen menjawab",
    pahami: "Memahami permintaan",
    pahami_examples: "Mengambil contoh uji",
    answer: "Jawaban akhir",
    A: "Percobaan A, langsung",
    B: "Percobaan B, tool Python",
    C: "Percobaan C, tool Python",
    think: "Thinking penuh",
    rescue: "Ringkas dari sisa",
    direct: "Menjawab langsung",
    repair: "Perbaikan kode",
  };
  return known[label] ?? label.replaceAll("_", " ");
}

export function stopLabel(stop: string): string {
  if (stop === "length") return "terpotong batas token";
  if (stop === "repeat") return "berulang";
  if (stop === "timeout") return "melewati waktu";
  return "selesai";
}
