import type { WorkspaceTraceStep } from "./workspace-run-trace";

const tools = new Map(
  Object.entries({
    analyze_history: "Memeriksa riwayat percakapan",
    search_verified_memory: "Mencari contoh yang sudah teruji",
    search_knowledge: "Mencari informasi di dokumen",
    get_source: "Membaca bagian dokumen",
    search_graph_entities: "Mencari hubungan antartopik",
    search_graph: "Mencari hubungan antartopik",
    traverse_graph: "Menelusuri hubungan antartopik",
    get_graph_evidence: "Membaca kutipan terkait",
    get_graph_status: "Memeriksa ketersediaan peta hubungan",
    campus_graph_extraction: "Memetakan hubungan dalam dokumen",
    estimate_tokens: "Memperkirakan panjang teks",
    inspect_capabilities: "Memeriksa kemampuan model",
    validate_candidate: "Memeriksa perubahan pertanyaan",
    evaluate_subset: "Menguji beberapa contoh",
    call_codex_target: "Meminta jawaban dari model",
  }),
);

export type ProgressStep = {
  label: string;
  state: "start" | "done" | "warning" | "failed" | "info";
  tool?: string;
};

function toolStep(
  name: unknown,
  started: boolean,
  failed: boolean,
  result: unknown,
): ProgressStep {
  const tool = typeof name === "string" && tools.has(name) ? name : undefined;
  const label = tool ? tools.get(tool)! : "Alat lain";
  const data =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  const count = data.evidenceCount ?? data.resultCount;
  const state =
    failed || data.executionStatus === "failed" || data.status === "failed"
      ? "failed"
      : started
        ? "start"
        : data.available === false
          ? "warning"
          : "done";
  const detail =
    state === "done" &&
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 0
      ? count === 0
        ? " (tidak ada hasil)"
        : ` (${count} hasil)`
      : "";
  return { label: label + detail, state, ...(tool ? { tool } : {}) };
}

export function progressStep(
  type: string,
  data: Record<string, unknown>,
): ProgressStep | null {
  if (type === "tool.started" || type === "tool.completed")
    return toolStep(
      data.toolName,
      type === "tool.started",
      data.status === "failed",
      data.resultSummary,
    );
  const info = (label: string): ProgressStep => ({ label, state: "info" });
  if (type === "candidate.proposed") return info("Usulan perbaikan sudah siap");
  if (type === "agent.finished") return info("Pemeriksaan selesai");
  if (type === "optimization.clarification.requested")
    return info("Menunggu penjelasan Anda");
  if (type === "optimization.clarification.answered")
    return info("Penjelasan Anda diterima");
  if (type !== "agent.action") return null;
  switch (data.phase) {
    case "pahami":
      return info("Memahami permintaan Anda");
    case "task_spec":
      return info(
        data.needsDocuments === true
          ? "Tugas dipahami, mencari di dokumen"
          : "Tugas dipahami",
      );
    case "solving":
      return info(
        data.route === "code" ? "Menulis dan menguji kode" : "Mengerjakan soal",
      );
    case "math_attempt":
      if (data.stepStatus !== "started") return null;
      return info(
        data.attempt === "think"
          ? "Berpikir lebih dalam, bisa beberapa menit"
          : data.attempt === "C"
            ? "Jawaban berbeda, mencoba cara ketiga"
            : "Mengerjakan dengan dua cara",
      );
    case "code_attempt":
      if (data.stepStatus !== "started") return null;
      return info(
        data.solverMode === "think"
          ? "Menulis kode dengan thinking, bisa beberapa menit"
          : data.solverMode === "repair"
            ? "Memperbaiki kode"
            : "Mencoba versi kode lain",
      );
    case "math_verdict":
    case "code_verdict":
      return info("Menyusun jawaban akhir");
    case "planning":
      return info("Memeriksa permintaan Anda");
    case "optimizer_decision":
    case "senopati_decision":
      return info("Menentukan langkah berikutnya");
    case "optimizer_rewrite":
    case "senopati_rewrite":
      return info("Menyusun ulang pertanyaan");
    case "decision":
      if (data.decisionOutcome === "no_change_recommended")
        return info("Menggunakan pertanyaan asli");
      return info("Langkah berikutnya sudah dipilih");
    case "clarification_required":
      return info("Menyiapkan pertanyaan klarifikasi");
    case "optimizer_fast_path":
      return info("Menggunakan pertanyaan asli");
    case "chunk_optimization":
      return info(
        data.decision === "started"
          ? "Memeriksa teks per bagian"
          : "Menggabungkan hasil pemeriksaan",
      );
    case "resource_planner":
      return info("Menentukan jumlah bagian yang bisa diproses bersamaan");
    case "optimization_decision":
      if (data.decision === "retry_invalid_format")
        return { label: "Hasil belum terbaca. Mencoba lagi", state: "warning" };
      return info(
        data.decision === "no_change"
          ? "Menggunakan pertanyaan asli"
          : "Memeriksa susunan pertanyaan",
      );
    case "rewrite_review":
    case "rewrite_validation":
      if (data.decision === "accepted")
        return info("Perubahan pertanyaan disetujui");
      if (data.decision === "fallback_original")
        return {
          label: "Perubahan tidak digunakan. Kembali ke pertanyaan asli",
          state: "warning",
        };
      return info("Memeriksa apakah maksud Anda tetap sama");
    case "graph_fallback":
      return {
        state: "warning",
        label: "Peta hubungan tidak tersedia. Beralih ke isi dokumen",
      };
    case "knowledge_retrieval": {
      if (data.strategyUsed === "none")
        return info("Melanjutkan tanpa pencarian dokumen");
      const method =
        data.strategyUsed === "graph"
          ? "hubungan antartopik"
          : data.strategyUsed === "hybrid"
            ? "kata kunci dan makna"
            : data.strategyUsed === "lexical"
              ? "kata kunci"
              : "isi dokumen";
      const count = data.evidenceCount;
      return {
        state: data.fallbackReason ? "warning" : "info",
        label:
          (data.fallbackReason
            ? "Pencarian alternatif menggunakan "
            : "Pencarian berdasarkan ") +
          method +
          (typeof count === "number" &&
          Number.isSafeInteger(count) &&
          count >= 0
            ? count === 0
              ? " tidak menemukan kutipan"
              : ` menemukan ${count} kutipan`
            : ""),
      };
    }
    case "target_context_budget":
      return data.evidenceTruncated === true
        ? {
            label: "Sebagian kutipan dipersingkat agar muat dalam pertanyaan",
            state: "warning",
          }
        : info("Menyiapkan bahan jawaban");
    case "answering":
      return info("Menyusun jawaban");
    case "senopati_provider_telemetry":
    case "step":
      // Langkah jejak kegiatan, ditampilkan di halaman Pengujian saja.
      return null;
    default:
      return info("Memproses permintaan");
  }
}

export function traceProgress(step: WorkspaceTraceStep): ProgressStep {
  if (step.kind === "other" && step.status === "decided")
    return (
      progressStep("agent.action", { ...step.output, phase: step.name }) ?? {
        state: "info",
        label: "Memproses permintaan",
      }
    );
  if (
    step.name === "optimizer_format_retry" ||
    step.name === "optimizer_decision"
  )
    return progressStep("agent.action", {
      phase: "optimization_decision",
      decision:
        step.name === "optimizer_format_retry"
          ? "retry_invalid_format"
          : step.output?.decision,
    })!;
  return toolStep(
    step.name,
    step.status === "started",
    step.status === "failed",
    step.output,
  );
}
