import { Worker, Queue, type Job } from "bullmq";
import { Redis } from "ioredis";
import { and, asc, desc, eq, inArray, isNull, lt, max, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  GraphBuildJobSchema,
  ControlledEvaluationRequestSchema,
  IdSchema,
  OptimizerProviderIdSchema,
  OptimizationClarificationQuestionSchema,
  OptimizationClarificationRequestedEventSchema,
  PromptOptimizationRequestSchema,
  WorkspaceRunRetrievalSelectionSchema,
  WorkspaceSourceManifestSchema,
  WorkspaceChatRequestSchema,
  WorkspaceFileDraftRunSchema,
  composeWorkspaceFileDraftPrompt,
  type WorkspaceSourceManifest,
  type OptimizerProviderId,
  type PromptOptimizationTargetSelection,
  type UsageMetric,
  type UsageSnapshot,
  type TargetProviderId,
  TargetProviderIdSchema,
} from "@promptlab/contracts";
import {
  createDatabaseClient,
  enqueueGraphBuild,
  GRAPH_RETRIEVAL_HARD_BOUNDS,
  getActiveGraphSnapshot,
  getKnowledgeEmbeddingIndexReadiness,
  graphSnapshotIsCurrent,
  previewGraphBuild,
  retrieveKnowledgeContext,
  isWorkspaceSourceManifestCurrent,
  schema,
} from "@promptlab/db";
import {
  CampusEmbeddingProvider,
  CampusChatProvider,
  ApiModelProviderError,
  ProviderRequestError,
  aggregateUsageProvenance,
  campusEmbeddingConfigurationFromEnvironment,
  campusProviderFromEnvironment,
  campusOptimizerTimeoutMsFromEnvironment,
  optimizerChatProviderFromEnvironment,
  optimizerCredentialFingerprintFromEnvironment,
  optimizerCredentialFingerprintFromSnapshot,
  optimizerModelIsConfigured,
  providerConnectionMatchesPolicy,
  providerPurposePolicy,
} from "@promptlab/providers";
import { campusConfigurationFromEnvironment } from "@promptlab/providers/campus";
import { campusVerificationMatchesConfiguration } from "@promptlab/providers/campus-verification";
import { reserveInferenceCall } from "@promptlab/providers/provider-smoke-ledger";
import { safeProviderFailureDiagnostics } from "./provider-failure-diagnostics.ts";
import {
  CodexProviderError,
  codexAccountFingerprintFromSnapshot,
  codexVerificationMatchesConfiguration,
  codexUsageSnapshot,
  connectCodexAppServer,
  executeCodexTurn,
  listCodexModels,
  readCodexAccount,
  type CodexAppServerSession,
} from "@promptlab/providers/codex";
import {
  AgentInterfaceError,
  ControlledEvaluationFatalError,
  ControlledEvaluationInterruptedError,
  isControlledEvaluationConfigurationValid,
  optimizePromptAutomatically,
  OptimizationFrozenExecutionSnapshotSchema,
  type OptimizationInvocation,
  type OptimizationFrozenExecutionSnapshot,
  type OptimizationTargetRecommendation,
  type OptimizationTargetSelectionEvidence,
  type OptimizationUsage,
  sha256Text,
} from "@promptlab/agent";
import { ToolExecutionError } from "@promptlab/tools";
import { z } from "zod";

import { executeGraphBuild } from "./graph-build.ts";
import {
  frozenOptimizerConnectionMatches,
  resolveFrozenOptimizerSelection,
} from "./optimizer-selection.ts";
import { parsePersistedRunIntent } from "./run-intent.ts";
import {
  WorkspaceChatTargetSchema,
  workspaceChatTargetMatchesVerifiedConfiguration,
} from "./run-intent.ts";
import {
  createFileDraftTaskOptimizationEvidence,
  createFileDraftTaskOptimizationInput,
  parseFileDraftPromptForOptimization,
  selectFileDraftTaskOptimization,
} from "./file-draft-optimization.ts";
import { withProviderInferenceReservation } from "./provider-campaign.ts";
import { runWorkspaceV4, type AnswerMode } from "./workspace-v4.ts";
import { runWorkspaceBaseline } from "./workspace-v4-baseline.ts";
import { describeSampling, TraceRecorder } from "./workspace-trace.ts";
import type { StreamChatRequest, StreamChatResult } from "./vllm-stream.ts";
import {
  createV4Solvers,
  sandboxFromEnvironment,
  v4StreamChatFromEnvironment,
} from "./workspace-v4-runtime.ts";
import {
  appendTraceStep,
  compactTrace,
  type WorkspaceChatTraceStep,
} from "./workspace-chat-trace.ts";
import {
  readClarificationContext,
  shouldSkipQueuedRunForClarification,
  type WorkerClarificationEvent,
} from "./clarifications.ts";
import { summarizePromptRunHistory } from "./prompt-run-history.ts";
import {
  assertRunActive,
  assertRunSourceSelectionAllowed,
  RunNoLongerActiveError,
  RunStatusWatchError,
  startRunStatusWatcher,
  transitionWhileRunIsActive,
  WorkerSourcePolicyError,
} from "./run-guards.ts";
import {
  type CurrentCodexModelCapability,
  OptimizationTargetSelectionError,
  resolveOptimizationTargetSelection,
} from "./optimization-target-selection.ts";
import {
  executeChatTargetTurn,
  isChatTargetSession,
  openChatTarget,
  type ChatTargetSession,
  type TargetTurnResult,
} from "./claude-target.ts";
import { createOptimizationGraphToolHandlers } from "./optimization-graph-tools.ts";
import { classifyRemoteOutcomeUnknown } from "./remote-failure-classification.ts";
import { resolveOptimizationEvaluationEvidence } from "./optimization-evaluation-evidence.ts";
import { executeControlledEvaluationBatch } from "./controlled-evaluation.ts";
import {
  executeKnowledgeEmbeddingJob,
  KnowledgeEmbeddingJobSchema,
  knowledgeEmbeddingJobFromOutbox,
} from "./knowledge-embedding-runtime.ts";
import {
  KNOWLEDGE_EMBEDDING_QUEUE_OPTIONS,
  knowledgeEmbeddingRetryDecision,
} from "./knowledge-embedding-retry.ts";
import { startWorkerReadinessServer } from "./readiness.ts";
import {
  buildWorkspaceEvidenceTargetContext,
  createWorkspaceTargetEvidencePack,
  type WorkspaceTargetEvidencePack,
} from "./workspace-graph-context.ts";
import { retrieveWorkspaceTargetSourceContext } from "./workspace-target-retrieval.ts";

const queueName = "promptlab-work";
const RunJobSchema = z.strictObject({ projectId: IdSchema, runId: IdSchema });
function withOptimizerInferenceReservation<T>(
  provider: OptimizerProviderId,
  invoke: () => Promise<T>,
): Promise<T> {
  return provider === "campus_gateway"
    ? withProviderInferenceReservation("campus_gateway", invoke)
    : invoke();
}

function concreteRetrievalStrategy(
  strategy: "auto" | "lexical" | "graph" | "full_context" | "hybrid",
): "lexical" | "graph" | "full_context" | "hybrid" {
  return strategy === "auto" ? "lexical" : strategy;
}

const databaseUrl = process.env.PROMPTLAB_DATABASE_URL;
const redisUrl = process.env.PROMPTLAB_REDIS_URL;

if (!databaseUrl || !redisUrl) {
  throw new Error(
    "Set PROMPTLAB_DATABASE_URL and PROMPTLAB_REDIS_URL for the isolated PromptLab worker.",
  );
}

const { db, pool } = createDatabaseClient(databaseUrl);
const queueConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});
const workerConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});
const queue = new Queue(queueName, {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: 1_000,
    removeOnFail: 1_000,
  },
});

function log(
  event: string,
  details: Record<string, string | number | boolean | null> = {},
) {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), event, ...details })}\n`,
  );
}

function campusEmbeddingRuntimeFromEnvironment(): {
  provider: CampusEmbeddingProvider | null;
  requestedModel: string | null;
  unavailableReason: string | null;
} {
  const env = process.env;
  try {
    const configuration = campusEmbeddingConfigurationFromEnvironment(env);
    if (configuration) {
      return {
        provider: new CampusEmbeddingProvider(configuration),
        requestedModel: configuration.requestedModel,
        unavailableReason: null,
      };
    }
    return {
      provider: null,
      requestedModel: env.PROMPTLAB_CAMPUS_EMBEDDING_MODEL?.trim() || null,
      unavailableReason: !env.PROMPTLAB_CAMPUS_EMBEDDING_ENDPOINT?.trim()
        ? "embedding_endpoint_not_configured"
        : !env.PROMPTLAB_CAMPUS_API_KEY?.trim()
          ? "embedding_credential_not_configured"
          : "embedding_model_not_configured",
    };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    return {
      provider: null,
      requestedModel: env.PROMPTLAB_CAMPUS_EMBEDDING_MODEL?.trim() || null,
      unavailableReason:
        code === "CAMPUS_EMBEDDING_ENDPOINT_INVALID"
          ? "embedding_endpoint_invalid"
          : code === "CAMPUS_EMBEDDING_TIMEOUT_INVALID"
            ? "embedding_timeout_invalid"
            : "embedding_configuration_invalid",
    };
  }
}

const campusEmbeddingRuntime = campusEmbeddingRuntimeFromEnvironment();
if (campusEmbeddingRuntime.unavailableReason) {
  log("campus_embedding_unavailable", {
    reason: campusEmbeddingRuntime.unavailableReason,
  });
}

function promptOptimizationFailureDetails(
  error: unknown,
  remoteOutcomeUnknown = false,
  optimizerProvider: OptimizerProviderId = "campus_gateway",
  targetProvider: string | null = null,
): { code: string; summary: string } | null {
  const optimizerName =
    optimizerProvider === "campus_gateway"
      ? "Senopati"
      : optimizerProvider === "claude_cli"
        ? "Claude Code"
        : "API optimizer";
  const targetName = targetLabel(targetProvider);
  if (error instanceof ApiModelProviderError) {
    const summaries: Record<ApiModelProviderError["code"], string> = {
      PROVIDER_CONFIGURATION_INVALID:
        "Konfigurasi server untuk API optimizer tidak valid.",
      INVALID_REQUEST: "Permintaan API optimizer tidak valid.",
      MODEL_NOT_ALLOWED:
        "Model API optimizer tidak termasuk daftar model server.",
      REQUEST_TOO_LARGE:
        "Permintaan API optimizer melewati batas ukuran server.",
      RESPONSE_TOO_LARGE: "Respons API optimizer melewati batas ukuran server.",
      RESPONSE_INVALID:
        "API optimizer mengembalikan respons yang tidak dapat diproses.",
      HTTP_ERROR:
        "API optimizer menolak permintaan. Periksa status koneksi provider.",
      NETWORK_ERROR:
        "API optimizer tidak dapat dihubungi. Periksa koneksi jaringan server.",
      REQUEST_ABORTED: remoteOutcomeUnknown
        ? "Permintaan API optimizer terhenti setelah dikirim. Periksa status Run sebelum mencoba lagi."
        : "Permintaan API optimizer dihentikan sebelum selesai.",
      REQUEST_TIMEOUT: remoteOutcomeUnknown
        ? "Batas waktu API optimizer tercapai. Periksa status Run sebelum mencoba lagi."
        : "API optimizer melewati batas waktu yang diizinkan.",
    };
    return {
      code: `API_MODEL_${error.code}`,
      summary:
        error.code === "HTTP_ERROR" && error.responseStatus !== null
          ? `API optimizer returned HTTP ${error.responseStatus}. Periksa status koneksi provider.`
          : summaries[error.code],
    };
  }
  if (error instanceof ProviderRequestError) {
    const transportCode = error.diagnostics?.transportCode;
    const transportHint = {
      ECONNRESET: "Gateway menutup koneksi",
      ECONNREFUSED: "Gateway menolak koneksi",
      ENOTFOUND: "Nama host gateway tidak ditemukan",
      EAI_AGAIN: "Pencarian alamat gateway gagal sementara",
      ETIMEDOUT: "Pembuatan koneksi ke gateway melewati batas waktu",
      UND_ERR_CONNECT_TIMEOUT:
        "Pembuatan koneksi ke gateway melewati batas waktu",
      UND_ERR_HEADERS_TIMEOUT: "Gateway terlalu lama mengirim header respons",
      UND_ERR_SOCKET: "Koneksi socket ke gateway terputus",
      OTHER: null,
    }[transportCode ?? "OTHER"];
    const transportDetail = transportHint ? ` (${transportHint})` : "";
    if (error.code === "PROVIDER_TRANSPORT_ERROR") {
      const phase =
        error.diagnostics?.phase === "response_body"
          ? "saat membaca isi respons"
          : error.diagnostics?.phase === "request_headers"
            ? "sebelum header respons diterima"
            : "saat berkomunikasi dengan gateway";
      const elapsedMs = error.diagnostics?.elapsedMs;
      const elapsed =
        elapsedMs === undefined
          ? ""
          : ` setelah ${Math.round(elapsedMs / 100) / 10} detik`;
      return {
        code: error.code,
        summary: remoteOutcomeUnknown
          ? `Koneksi ke ${optimizerName} terputus ${phase}${elapsed}${transportDetail}. Provider mungkin sudah menerima permintaan; periksa status Run sebelum mengirim ulang.`
          : `Koneksi ke ${optimizerName} terputus ${phase}${elapsed}${transportDetail}. Periksa koneksi provider, lalu coba lagi.`,
      };
    }
    if (error.diagnostics?.phase === "request_headers") {
      const elapsedMs = error.diagnostics.elapsedMs;
      const elapsed =
        elapsedMs === undefined
          ? ""
          : ` setelah ${Math.round(elapsedMs / 100) / 10} detik`;
      return {
        code: error.code,
        summary: remoteOutcomeUnknown
          ? `Request ke ${optimizerName} terputus sebelum header respons HTTP diterima${elapsed}. Provider mungkin sudah menerima request; periksa status Run sebelum mengirim ulang.`
          : `Request ke ${optimizerName} berhenti sebelum header respons HTTP diterima${elapsed}. Periksa koneksi provider, lalu coba lagi.`,
      };
    }
    const status = error.diagnostics?.responseStatus;
    if (status !== undefined && status >= 400) {
      const elapsedMs = error.diagnostics?.elapsedMs;
      if (status === 504) {
        const elapsed =
          elapsedMs === undefined
            ? ""
            : ` setelah ${Math.round(elapsedMs / 100) / 10} detik`;
        return {
          code: error.code,
          summary: remoteOutcomeUnknown
            ? `${optimizerName} mengembalikan HTTP 504${elapsed}. Hasil pemrosesan request belum diketahui; periksa status Run sebelum mengirim ulang.`
            : `${optimizerName} mengembalikan HTTP 504${elapsed}. Provider menghentikan request sebelum jawaban selesai; coba lagi nanti.`,
        };
      }
      if (status !== undefined) {
        return {
          code: error.code,
          summary: remoteOutcomeUnknown
            ? `${optimizerName} mengembalikan HTTP ${status}. Hasil pemrosesan request belum diketahui; periksa status Run sebelum mengirim ulang.`
            : `${optimizerName} mengembalikan HTTP ${status}. Periksa status provider, lalu coba lagi.`,
        };
      }
    }
    if (error.diagnostics?.outputTruncated) {
      return {
        code: error.code,
        summary: `Jawaban ${optimizerName} terpotong pada batas token. PromptLab menolaknya agar keputusan parsial tidak diproses; coba lagi dengan permintaan yang lebih ringkas.`,
      };
    }
    if (error.diagnostics?.outputEmpty) {
      return {
        code: error.code,
        summary: `${optimizerName} merespons tanpa teks jawaban. PromptLab menolak respons kosong; coba lagi atau periksa model di Pengaturan.`,
      };
    }
    const summary = {
      AUTH_REQUIRED: `Koneksi ${optimizerName} ditolak. Periksa status koneksi di Pengaturan, lalu coba lagi.`,
      PROVIDER_HTTP_ERROR: `${optimizerName} tidak dapat dihubungi. Periksa koneksi dan status provider, lalu coba lagi.`,
      PROVIDER_TRANSPORT_ERROR: `Koneksi ke ${optimizerName} terputus sebelum header respons diterima. Provider mungkin sudah menerima permintaan; periksa status Run sebelum mengirim ulang.`,
      PROVIDER_RESPONSE_INVALID: `Balasan ${optimizerName} tidak dapat dibaca. Coba lagi; jika berulang, periksa model di Pengaturan.`,
      PROVIDER_TIMEOUT: `${optimizerName} melewati batas waktu. Coba Run lagi beberapa saat kemudian.`,
      PROVIDER_ABORTED: `Permintaan ke ${optimizerName} terhenti. Jalankan Run lagi jika proses tidak sengaja dihentikan.`,
      PROVIDER_REQUEST_LIMIT:
        "Permintaan optimasi melebihi batas provider. Ringkas tugas atau kurangi konteks terpilih, lalu coba lagi.",
      PROVIDER_RESPONSE_TOO_LARGE: `Respons ${optimizerName} melewati batas ukuran yang dikonfigurasi. Coba lagi dengan permintaan yang lebih ringkas.`,
      PROVIDER_CAPACITY_EXCEEDED: `Kapasitas inferensi ${optimizerName} sedang penuh. Coba lagi beberapa saat kemudian.`,
    }[error.code];
    return { code: error.code, summary };
  }

  if (error instanceof CodexProviderError) {
    const summary =
      error.code === "codex_not_logged_in"
        ? `${targetName} belum terhubung. Login ${targetName} di Pengaturan, lalu coba lagi.`
        : error.code === "codex_model_unavailable"
          ? `Model ${targetName} yang dipilih tidak tersedia. Pilih model lain di Pengaturan.`
          : error.code === "codex_reasoning_effort_unavailable"
            ? `Katalog ${targetName} aktif tidak mendukung effort yang dipilih atau diwajibkan kebijakan Auto untuk model ini. Periksa kemampuan model dan pilihan effort, lalu coba lagi.`
            : error.code === "codex_turn_timeout"
              ? `${targetName} melewati batas waktu saat mencoba prompt. Coba lagi beberapa saat kemudian.`
              : `${targetName} tidak dapat menyelesaikan pengujian prompt. Periksa status ${targetName} di Pengaturan, lalu coba lagi.`;
    return { code: error.code, summary };
  }

  if (error instanceof AgentInterfaceError) {
    if (error.code === "INVALID_TOOL_CALL") {
      return {
        code: "OPTIMIZER_TOOL_NOT_ALLOWED",
        summary: `${optimizerName} meminta langkah yang tidak tersedia. Coba lagi; jika berulang, pilih model lain di Pengaturan.`,
      };
    }

    return {
      code: "OPTIMIZER_OUTPUT_INVALID",
      summary: `Jawaban ${optimizerName} tidak sesuai format yang dapat diproses. Coba lagi; jika berulang, pilih model lain di Pengaturan.`,
    };
  }

  if (error instanceof ToolExecutionError) {
    return {
      code:
        error.code === "INVALID_TOOL_CALL"
          ? "OPTIMIZER_TOOL_NOT_ALLOWED"
          : "OPTIMIZATION_TOOL_FAILED",
      summary:
        error.code === "INVALID_TOOL_CALL" ||
        error.code === "TOOL_NOT_AVAILABLE"
          ? `${optimizerName} meminta langkah yang tidak tersedia. Coba lagi; jika berulang, pilih model lain di Pengaturan.`
          : "Salah satu langkah optimasi tidak dapat diselesaikan. Coba Run lagi.",
    };
  }

  if (!(error instanceof Error)) return null;
  switch (error.message) {
    case "MODEL_OUTPUT_INVALID_JSON":
    case "MODEL_OUTPUT_INVALID_SCHEMA":
      return {
        code: "OPTIMIZER_OUTPUT_INVALID",
        summary: `Jawaban ${optimizerName} tidak sesuai format yang dapat diproses. Coba lagi; jika berulang, pilih model lain di Pengaturan.`,
      };
    case "AGENT_TOOL_NOT_ALLOWED":
      return {
        code: "OPTIMIZER_TOOL_NOT_ALLOWED",
        summary: `${optimizerName} meminta langkah yang tidak tersedia. Coba lagi; jika berulang, pilih model lain di Pengaturan.`,
      };
    case "OPTIMIZATION_MODEL_CALL_BUDGET_EXCEEDED":
    case "OPTIMIZATION_TARGET_CALL_BUDGET_EXCEEDED":
      return {
        code: "OPTIMIZATION_LIMIT_REACHED",
        summary:
          "Proses mencapai batas aman untuk jumlah langkah. Coba lagi dengan contoh atau arahan yang lebih singkat.",
      };
    case "CODEX_SESSION_MISSING":
      return {
        code: "CODEX_SESSION_UNAVAILABLE",
        summary: `Sesi ${targetName} terhenti. Periksa status ${targetName} di Pengaturan, lalu coba lagi.`,
      };
    case "CAMPUS_OPTIMIZER_TIMEOUT_INVALID":
      return {
        code: "PROMPT_OPTIMIZATION_CONFIG_INVALID",
        summary:
          "Batas waktu provider Campus tidak valid. Periksa PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS, lalu jalankan lagi.",
      };
    case "OPTIMIZER_CONNECTION_MISSING":
      return {
        code: "SENOPATI_CONNECTION_UNAVAILABLE",
        summary: `Koneksi ${optimizerName} belum tersedia. Periksa status provider di Pengaturan, lalu coba lagi.`,
      };
    default:
      return null;
  }
}

async function pauseRun(
  projectId: string,
  runId: string,
  reason: string,
  errorSummary = "Provider tidak siap saat job diproses. Tidak ada inference yang dikirim.",
): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      )
      .for("update");
    if (!run || run.status !== "queued") return;
    await tx
      .update(schema.runs)
      .set({
        status: "paused_auth_required",
        errorCode: reason,
        errorSummary,
        finishedAt: new Date(),
      })
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      );
    const [last] = await tx
      .select({ sequence: max(schema.runEvents.sequence) })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, projectId),
          eq(schema.runEvents.runId, runId),
        ),
      );
    await tx.insert(schema.runEvents).values({
      projectId,
      runId,
      sequence: (last?.sequence ?? 0) + 1,
      eventType: "run.status",
      payload: { status: "paused_auth_required", reason },
    });
  });
}

async function failQueuedRun(
  projectId: string,
  runId: string,
  errorCode: string,
  errorSummary: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      )
      .for("update");
    if (!run || run.status !== "queued") return;
    await tx
      .update(schema.runs)
      .set({
        status: "failed",
        errorCode,
        errorSummary,
        finishedAt: new Date(),
      })
      .where(
        and(
          eq(schema.runs.projectId, projectId),
          eq(schema.runs.id, runId),
          eq(schema.runs.status, "queued"),
        ),
      );
    const [last] = await tx
      .select({ sequence: max(schema.runEvents.sequence) })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, projectId),
          eq(schema.runEvents.runId, runId),
        ),
      );
    await tx.insert(schema.runEvents).values({
      projectId,
      runId,
      sequence: (last?.sequence ?? 0) + 1,
      eventType: "run.failed",
      payload: { status: "failed", errorCode },
    });
  });
}

async function markInterruptedRunAfterRedelivery(input: {
  projectId: string;
  runId: string;
  provider: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
        ),
      )
      .for("update");
    if (!run || run.status !== "running") return false;

    const [attempt] = await tx
      .select({ id: schema.modelAttempts.id })
      .from(schema.modelAttempts)
      .where(
        and(
          eq(schema.modelAttempts.projectId, input.projectId),
          eq(schema.modelAttempts.runId, input.runId),
          eq(schema.modelAttempts.status, "running"),
        ),
      )
      .orderBy(desc(schema.modelAttempts.attemptNumber))
      .limit(1)
      .for("update");

    const errorCode = "WORKER_INTERRUPTED";
    const errorSummary =
      "Worker terhenti sebelum jawaban tersimpan. Hasil provider mungkin sudah dibuat; run tidak dijalankan ulang otomatis.";
    const finishedAt = new Date();

    if (attempt) {
      await tx
        .update(schema.modelAttempts)
        .set({
          status: "interrupted_unknown",
          errorCode,
          remoteOutcomeKnown: false,
          finishedAt,
        })
        .where(
          and(
            eq(schema.modelAttempts.projectId, input.projectId),
            eq(schema.modelAttempts.id, attempt.id),
            eq(schema.modelAttempts.status, "running"),
          ),
        );
    }

    await tx
      .update(schema.runs)
      .set({
        status: "interrupted_unknown",
        errorCode,
        errorSummary,
        finishedAt,
      })
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
          eq(schema.runs.status, "running"),
        ),
      );

    const [last] = await tx
      .select({ sequence: max(schema.runEvents.sequence) })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, input.projectId),
          eq(schema.runEvents.runId, input.runId),
        ),
      );
    await tx.insert(schema.runEvents).values({
      projectId: input.projectId,
      runId: input.runId,
      sequence: (last?.sequence ?? 0) + 1,
      eventType: "run.failed",
      attemptId: attempt?.id ?? null,
      payload: {
        status: "interrupted_unknown",
        errorCode,
        errorSummary,
        remoteOutcomeUnknown: true,
        failedProvider: input.provider,
        failedStage: "worker_recovery",
      },
    });
    return true;
  });
}

interface PreparedTarget {
  provider: TargetProviderId;
  session: CodexAppServerSession | ChatTargetSession;
  cliVersion: string;
  codexHomeFingerprint: string;
  accountFingerprint: string;
  resolvedModel: string;
  sentReasoningEffort: string | undefined;
  targetSelection: OptimizationTargetSelectionEvidence;
  models: CurrentCodexModelCapability[];
}

function targetLabel(provider: string | null | undefined): string {
  return provider === "vllm_local"
    ? "Senopati"
    : provider === "claude_cli"
      ? "Claude Code"
      : "Codex";
}

function resolveTargetSelectionOrThrow(
  provider: TargetProviderId,
  input: Parameters<typeof resolveOptimizationTargetSelection>[0],
): ReturnType<typeof resolveOptimizationTargetSelection> {
  try {
    return resolveOptimizationTargetSelection(input);
  } catch (error) {
    if (!(error instanceof OptimizationTargetSelectionError)) throw error;
    throw new CodexProviderError(
      error.code,
      error.code === "codex_model_unavailable"
        ? `No compatible text model is available in the current ${targetLabel(provider)} model catalog.`
        : `No compatible reasoning effort is available in the current ${targetLabel(provider)} model catalog.`,
    );
  }
}

/** Verification-campaign ledgers only track Codex target calls. */
async function reserveTargetInferenceCall(
  provider: TargetProviderId,
): Promise<void> {
  if (provider === "codex_app_server") await reserveInferenceCall(provider);
}

function withTargetInferenceReservation<T>(
  provider: TargetProviderId,
  invoke: () => Promise<T>,
): Promise<T> {
  return provider === "codex_app_server"
    ? withProviderInferenceReservation(provider, invoke)
    : invoke();
}

async function prepareTarget(
  provider: TargetProviderId,
  snapshot: unknown,
  requestedModel: string,
  reasoningEffort?: string,
  selection?: PromptOptimizationTargetSelection,
  frozenSelection?: OptimizationTargetSelectionEvidence | null,
  recommendation?: OptimizationTargetRecommendation | null,
): Promise<PreparedTarget> {
  if (provider === "claude_cli" || provider === "vllm_local") {
    const opened = openChatTarget(provider, snapshot, requestedModel);
    const requestedReasoningEffort =
      selection?.reasoningEffort === "auto" ? undefined : reasoningEffort;
    const targetSelection = resolveTargetSelectionOrThrow(provider, {
      models: opened.models,
      requestedModel,
      ...(requestedReasoningEffort !== undefined
        ? { requestedReasoningEffort }
        : {}),
      ...(selection ? { selection } : {}),
      ...(frozenSelection ? { frozenSelection } : {}),
      ...(recommendation ? { recommendation } : {}),
      observedAt: new Date().toISOString(),
    });
    return {
      provider,
      session: opened.session,
      cliVersion: provider === "vllm_local" ? "vllm" : "claude-code",
      codexHomeFingerprint: "",
      accountFingerprint: "",
      resolvedModel: targetSelection.model.id,
      sentReasoningEffort: targetSelection.sentReasoningEffort,
      targetSelection: targetSelection.evidence,
      models: opened.models,
    };
  }
  return prepareCodexTarget(
    snapshot,
    requestedModel,
    reasoningEffort,
    selection,
    frozenSelection,
    recommendation,
  );
}

async function executeTargetTurn(
  input: Omit<Parameters<typeof executeCodexTurn>[0], "session"> & {
    session: CodexAppServerSession | ChatTargetSession;
  },
): Promise<TargetTurnResult> {
  if (isChatTargetSession(input.session)) {
    return executeChatTargetTurn(input.session, {
      requestedModel: input.requestedModel,
      ...(input.reasoningEffort !== undefined
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      text: input.text,
      ...(input.beforeGeneration
        ? { beforeGeneration: input.beforeGeneration }
        : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  return executeCodexTurn({ ...input, session: input.session });
}

async function prepareCodexTarget(
  snapshot: unknown,
  requestedModel: string,
  reasoningEffort?: string,
  selection?: PromptOptimizationTargetSelection,
  frozenSelection?: OptimizationTargetSelectionEvidence | null,
  recommendation?: OptimizationTargetRecommendation | null,
): Promise<PreparedTarget> {
  const expectedAccountFingerprint =
    codexAccountFingerprintFromSnapshot(snapshot);
  if (
    !expectedAccountFingerprint ||
    !codexVerificationMatchesConfiguration(snapshot, requestedModel)
  ) {
    throw new CodexProviderError(
      "codex_policy_unverified",
      "Persisted Codex verification does not match the requested run.",
    );
  }
  const connected = await connectCodexAppServer();
  try {
    if (
      !codexVerificationMatchesConfiguration(
        snapshot,
        requestedModel,
        connected.codexHomeFingerprint,
      )
    ) {
      throw new CodexProviderError(
        "codex_policy_unverified",
        "Persisted Codex verification belongs to a different dedicated auth home.",
      );
    }
    const account = await readCodexAccount(
      connected.session,
      connected.codexHomeFingerprint,
    );
    if (account.identityFingerprint !== expectedAccountFingerprint) {
      throw new CodexProviderError(
        "codex_policy_unverified",
        "The signed-in Codex account changed after verification.",
      );
    }
    const models = await listCodexModels(connected.session);
    let targetSelection: ReturnType<typeof resolveOptimizationTargetSelection>;
    try {
      const requestedReasoningEffort =
        selection?.reasoningEffort === "auto" ? undefined : reasoningEffort;
      targetSelection = resolveOptimizationTargetSelection({
        models,
        requestedModel,
        ...(requestedReasoningEffort !== undefined
          ? { requestedReasoningEffort }
          : {}),
        ...(selection ? { selection } : {}),
        ...(frozenSelection ? { frozenSelection } : {}),
        ...(recommendation ? { recommendation } : {}),
        observedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (!(error instanceof OptimizationTargetSelectionError)) throw error;
      throw new CodexProviderError(
        error.code,
        error.code === "codex_model_unavailable"
          ? "No compatible text model is available in the current Codex model catalog."
          : "No compatible reasoning effort is available in the current Codex model catalog.",
      );
    }
    return {
      provider: "codex_app_server",
      session: connected.session,
      cliVersion: connected.cliVersion,
      codexHomeFingerprint: connected.codexHomeFingerprint,
      accountFingerprint: account.identityFingerprint,
      resolvedModel: targetSelection.model.id,
      sentReasoningEffort: targetSelection.sentReasoningEffort,
      targetSelection: targetSelection.evidence,
      models,
    };
  } catch (error) {
    await connected.session.close();
    throw error;
  }
}

function unknownMetric(reason: string): UsageMetric {
  return { status: "unknown", value: null, reason };
}

function measuredMetric(
  metric: UsageMetric,
  text: string,
  observedAt: string,
  method: string,
): UsageMetric {
  if (metric.status !== "unknown") return metric;
  return {
    status: "estimated",
    value: Math.ceil(text.length / 4),
    observedAt,
    method,
  };
}

function totalTokenMetric(
  inputTokens: UsageMetric,
  outputTokens: UsageMetric,
  observedAt: string,
): UsageMetric {
  if (inputTokens.status === "unknown" || outputTokens.status === "unknown") {
    return unknownMetric("Input atau output token tidak tersedia.");
  }
  const reported =
    inputTokens.status === "reported" && outputTokens.status === "reported";
  return {
    status: reported ? "reported" : "estimated",
    value: inputTokens.value + outputTokens.value,
    observedAt,
    method: reported
      ? "sum_of_provider_usage"
      : "sum_of_reported_and_estimated_usage",
  };
}

function optimizationUsage(
  inputMetric: UsageMetric,
  outputMetric: UsageMetric,
  inputText: string,
  outputText: string,
  observedAt: string,
): OptimizationUsage {
  const inputTokens = measuredMetric(
    inputMetric,
    inputText,
    observedAt,
    "request_characters_divided_by_four",
  );
  const outputTokens = measuredMetric(
    outputMetric,
    outputText,
    observedAt,
    "response_characters_divided_by_four",
  );
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokenMetric(inputTokens, outputTokens, observedAt),
  };
}

function usageSnapshotForOptimization(
  usage: OptimizationUsage,
  responseId: string | null,
): UsageSnapshot {
  const cacheUnknown = unknownMetric(
    "Provider tidak melaporkan cache token untuk per-run optimasi.",
  );
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: cacheUnknown,
    cacheWriteTokens: cacheUnknown,
    // Cache metrics are not included in the side-by-side comparison.
    completeness: "partial",
    responseId,
    mapperVersion: "prompt-optimization-usage-v1",
  };
}

async function storeOptimizationUsage(input: {
  projectId: string;
  runId: string;
  attemptId: string;
  provider: OptimizerProviderId | "codex_app_server";
  purpose: "optimizer" | "target";
  responseId: string | null;
  usage: OptimizationUsage;
  observedAt: string;
}) {
  const snapshot = usageSnapshotForOptimization(input.usage, input.responseId);
  const tokenValue = (metric: UsageMetric) =>
    metric.status === "unknown" ? null : metric.value;
  await db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
        ),
      )
      .for("update");
    if (lockedRun?.status !== "running") return;
    await tx.insert(schema.usageRecords).values({
      projectId: input.projectId,
      runId: input.runId,
      attemptId: input.attemptId,
      provider: input.provider,
      purpose: input.purpose,
      providerResponseId: input.responseId,
      inputTokens: tokenValue(input.usage.inputTokens),
      outputTokens: tokenValue(input.usage.outputTokens),
      cacheReadTokens: null,
      cacheWriteTokens: null,
      provenance: aggregateUsageProvenance(snapshot),
      completeness: snapshot.completeness,
      mapperVersion: snapshot.mapperVersion,
      sanitizedRawUsage: {
        ...snapshot,
        totalTokens: input.usage.totalTokens,
      },
      observedAt: new Date(input.observedAt),
    });
  });
}

async function storeControlledEvaluationUsage(input: {
  provider: TargetProviderId;
  projectId: string;
  runId: string;
  attemptId: string;
  responseId: string | null;
  usage: UsageSnapshot;
  observedAt: string;
}) {
  const tokenValue = (metric: UsageMetric) =>
    metric.status === "unknown" ? null : metric.value;
  await db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
        ),
      )
      .for("update");
    if (lockedRun?.status !== "running") return;
    await tx.insert(schema.usageRecords).values({
      projectId: input.projectId,
      runId: input.runId,
      attemptId: input.attemptId,
      provider: input.provider,
      purpose: "target",
      providerResponseId: input.responseId,
      inputTokens: tokenValue(input.usage.inputTokens),
      outputTokens: tokenValue(input.usage.outputTokens),
      cacheReadTokens: tokenValue(input.usage.cacheReadTokens),
      cacheWriteTokens: tokenValue(input.usage.cacheWriteTokens),
      provenance: aggregateUsageProvenance(input.usage),
      completeness: input.usage.completeness,
      mapperVersion: "controlled-evaluation-usage-v1",
      sanitizedRawUsage: input.usage,
      observedAt: new Date(input.observedAt),
    });
  });
}

async function readPromptRunHistory(input: {
  projectId: string;
  promptId: string;
  currentRunId: string;
}): Promise<Array<{ id: string; summary: string }>> {
  const versions = await db
    .select({ id: schema.promptVersions.id })
    .from(schema.promptVersions)
    .where(
      and(
        eq(schema.promptVersions.projectId, input.projectId),
        eq(schema.promptVersions.promptId, input.promptId),
      ),
    );
  const versionIds = versions.map((version) => version.id);
  if (versionIds.length === 0) return [];
  const runs = await db
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.projectId, input.projectId),
        inArray(schema.runs.promptVersionId, versionIds),
        eq(schema.runs.purpose, "target"),
        eq(schema.runs.status, "succeeded"),
      ),
    )
    .orderBy(desc(schema.runs.createdAt))
    .limit(12);
  const runIds = runs
    .map((item) => item.id)
    .filter((id) => id !== input.currentRunId)
    .slice(0, 6);
  if (runIds.length === 0) return [];
  const events = await db
    .select({
      projectId: schema.runEvents.projectId,
      runId: schema.runEvents.runId,
      sequence: schema.runEvents.sequence,
      eventType: schema.runEvents.eventType,
      payload: schema.runEvents.payload,
    })
    .from(schema.runEvents)
    .where(
      and(
        eq(schema.runEvents.projectId, input.projectId),
        inArray(schema.runEvents.runId, runIds),
        inArray(schema.runEvents.eventType, [
          "run.completed",
          "optimization.vote",
        ]),
      ),
    )
    .orderBy(asc(schema.runEvents.sequence));
  return summarizePromptRunHistory({
    projectId: input.projectId,
    runIds,
    events,
  });
}

async function persistOptimizationClarification(input: {
  projectId: string;
  runId: string;
  attemptId: string;
  provider: OptimizerProviderId;
  promptId: string;
  promptVersionId: string;
  clarification: unknown;
  metrics: {
    optimizationOverheadMs: number;
    optimizerElapsedMs: number;
    optimizerOverheadMs: number;
    optimizerCalls: number;
    decisionTurnCount: number;
    toolCallCount: number;
    targetCallCount: number;
    targetSelection: OptimizationTargetSelectionEvidence | null;
  };
}): Promise<{ applied: false } | { applied: true; clarificationId: string }> {
  const publicQuestion = OptimizationClarificationQuestionSchema.parse(
    input.clarification,
  );
  const question = OptimizationClarificationRequestedEventSchema.parse({
    ...publicQuestion,
    promptId: input.promptId,
    promptVersionId: input.promptVersionId,
  });
  return db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
        ),
      )
      .for("update");
    if (lockedRun?.status !== "running") return { applied: false };

    const [last] = await tx
      .select({ sequence: max(schema.runEvents.sequence) })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, input.projectId),
          eq(schema.runEvents.runId, input.runId),
        ),
      );
    const firstSequence = (last?.sequence ?? 0) + 1;
    await tx.insert(schema.runEvents).values({
      projectId: input.projectId,
      runId: input.runId,
      sequence: firstSequence,
      eventType: "usage.snapshot",
      attemptId: input.attemptId,
      payload: {
        mode: "prompt_optimization",
        status: "clarification_required",
        provider: input.provider,
        purpose: "optimizer",
        stage: "clarification_preflight",
        optimizationOverheadMs: input.metrics.optimizationOverheadMs,
        optimizerElapsedMs: input.metrics.optimizerElapsedMs,
        optimizerOverheadMs: input.metrics.optimizerOverheadMs,
        activeBudgetMs: 180_000,
        optimizerCalls: input.metrics.optimizerCalls,
        decisionTurnCount: input.metrics.decisionTurnCount,
        toolCallCount: input.metrics.toolCallCount,
        targetCallCount: input.metrics.targetCallCount,
        targetSelection: input.metrics.targetSelection,
      },
    });
    const [requested] = await tx
      .insert(schema.runEvents)
      .values({
        projectId: input.projectId,
        runId: input.runId,
        sequence: firstSequence + 1,
        eventType: "optimization.clarification.requested",
        attemptId: input.attemptId,
        payload: question,
      })
      .returning({ id: schema.runEvents.id });
    if (!requested)
      throw new Error("Clarification event insert returned no row");

    await tx
      .update(schema.modelAttempts)
      .set({
        status: "clarification_required",
        remoteOutcomeKnown: true,
        finishedAt: new Date(),
      })
      .where(
        and(
          eq(schema.modelAttempts.projectId, input.projectId),
          eq(schema.modelAttempts.id, input.attemptId),
        ),
      );
    await tx
      .update(schema.runs)
      .set({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        errorCode: null,
        errorSummary: null,
      })
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
          eq(schema.runs.status, "running"),
        ),
      );
    await tx.insert(schema.runEvents).values({
      projectId: input.projectId,
      runId: input.runId,
      sequence: firstSequence + 2,
      eventType: "run.status",
      attemptId: input.attemptId,
      payload: { status: "queued", reason: "awaiting_user_input" },
    });
    return { applied: true, clarificationId: requested.id };
  });
}

async function persistPromptOptimizationDraft(input: {
  projectId: string;
  runId: string;
  promptId: string;
  parentVersionId: string;
  text: string;
  invariants: readonly string[];
}): Promise<string> {
  return db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.projectId, input.projectId),
          eq(schema.runs.id, input.runId),
        ),
      )
      .for("update");
    if (lockedRun?.status !== "running") {
      throw new RunNoLongerActiveError(lockedRun?.status ?? null);
    }
    const [prompt] = await tx
      .select({ id: schema.prompts.id })
      .from(schema.prompts)
      .where(
        and(
          eq(schema.prompts.projectId, input.projectId),
          eq(schema.prompts.id, input.promptId),
          isNull(schema.prompts.deletedAt),
        ),
      )
      .for("update");
    if (!prompt) throw new Error("PROMPT_NOT_FOUND");
    const [maximum] = await tx
      .select({ value: max(schema.promptVersions.version) })
      .from(schema.promptVersions)
      .where(
        and(
          eq(schema.promptVersions.projectId, input.projectId),
          eq(schema.promptVersions.promptId, input.promptId),
        ),
      );
    const contentHash = createHash("sha256").update(input.text).digest("hex");
    const invariantDefinition = [...input.invariants];
    const invariantHash = createHash("sha256")
      .update(JSON.stringify(invariantDefinition))
      .digest("hex");
    const [draft] = await tx
      .insert(schema.promptVersions)
      .values({
        projectId: input.projectId,
        promptId: input.promptId,
        version: (maximum?.value ?? 0) + 1,
        parentVersionId: input.parentVersionId,
        text: input.text,
        contentHash,
        invariantDefinition,
        invariantHash,
        createdBy: "prompt_optimization",
      })
      .returning({ id: schema.promptVersions.id });
    if (!draft) throw new Error("Prompt draft insert returned no row");
    // Deliberately leave prompts.currentVersionId untouched until the user applies it.
    return draft.id;
  });
}

async function executeRun(raw: unknown): Promise<void> {
  const parsed = RunJobSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid run job schema");
  const { projectId, runId } = parsed.data;

  const [run] = await db
    .select({
      id: schema.runs.id,
      projectId: schema.runs.projectId,
      promptVersionId: schema.runs.promptVersionId,
      providerConnectionId: schema.runs.providerConnectionId,
      purpose: schema.runs.purpose,
      provider: schema.runs.provider,
      requestedModel: schema.runs.requestedModel,
      status: schema.runs.status,
      configSnapshot: schema.runs.configSnapshot,
    })
    .from(schema.runs)
    .where(and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)))
    .limit(1);

  if (!run) return;
  if (run.status === "running") {
    const interrupted = await markInterruptedRunAfterRedelivery({
      projectId,
      runId,
      provider: run.provider,
    });
    if (interrupted) {
      log("run_interrupted_after_worker_recovery", {
        projectId,
        runId,
        errorCode: "WORKER_INTERRUPTED",
      });
    }
    return;
  }
  if (run.status !== "queued") return;
  const clarificationEvents: WorkerClarificationEvent[] = await db
    .select({
      id: schema.runEvents.id,
      projectId: schema.runEvents.projectId,
      runId: schema.runEvents.runId,
      sequence: schema.runEvents.sequence,
      eventType: schema.runEvents.eventType,
      payload: schema.runEvents.payload,
    })
    .from(schema.runEvents)
    .where(
      and(
        eq(schema.runEvents.projectId, projectId),
        eq(schema.runEvents.runId, runId),
        inArray(schema.runEvents.eventType, [
          "optimization.clarification.requested",
          "optimization.clarification.answered",
        ]),
      ),
    )
    .orderBy(asc(schema.runEvents.sequence));
  if (
    shouldSkipQueuedRunForClarification({
      projectId,
      runId,
      status: run.status,
      events: clarificationEvents,
    })
  ) {
    log("run_waiting_for_clarification", { runId });
    return;
  }
  const storedRunIntent = parsePersistedRunIntent({
    provider: run.provider,
    purpose: run.purpose,
    configSnapshot: run.configSnapshot,
  });
  if (!storedRunIntent.success) {
    await failQueuedRun(
      projectId,
      runId,
      "RUN_INTENT_CONFIG_INVALID",
      "The persisted run intent is invalid; no provider request was sent.",
    );
    return;
  }
  const storedSelection = WorkspaceRunRetrievalSelectionSchema.safeParse(
    run.configSnapshot.retrieval ?? { strategy: "lexical", sourceIds: [] },
  );
  if (!storedSelection.success) {
    await failQueuedRun(
      projectId,
      runId,
      "RUN_RETRIEVAL_SELECTION_INVALID",
      "The persisted retrieval selection is invalid; no provider request was sent.",
    );
    return;
  }
  const optimizationRequested =
    storedRunIntent.data.runIntent === "prompt_optimization";
  const controlledEvaluationRequested =
    storedRunIntent.data.runIntent === "controlled_evaluation";
  const storedOptimization = optimizationRequested
    ? PromptOptimizationRequestSchema.safeParse(run.configSnapshot.optimization)
    : null;
  const storedControlledEvaluation = controlledEvaluationRequested
    ? ControlledEvaluationRequestSchema.safeParse(
        run.configSnapshot.controlledEvaluation,
      )
    : null;
  const workspaceChatRequested =
    storedRunIntent.data.runIntent === "workspace_chat";
  if (storedSelection.data.strategy === "auto" && !workspaceChatRequested) {
    await failQueuedRun(
      projectId,
      runId,
      "RUN_RETRIEVAL_SELECTION_INVALID",
      "Auto retrieval is only available for Workspace chat; no provider request was sent.",
    );
    return;
  }
  const hasWorkspaceSourceManifest = Object.hasOwn(
    run.configSnapshot,
    "workspaceSourceManifest",
  );
  const storedWorkspaceSourceManifest =
    workspaceChatRequested && hasWorkspaceSourceManifest
      ? WorkspaceSourceManifestSchema.safeParse(
          run.configSnapshot.workspaceSourceManifest,
        )
      : null;
  const workspaceFileDraftRequested =
    storedRunIntent.data.runIntent === "workspace_file_draft";
  const storedWorkspaceChat = workspaceChatRequested
    ? WorkspaceChatRequestSchema.safeParse(run.configSnapshot.workspaceChat)
    : null;
  const storedWorkspaceChatTarget = workspaceChatRequested
    ? WorkspaceChatTargetSchema.safeParse(
        run.configSnapshot.workspaceChatTarget ?? null,
      )
    : null;
  const storedWorkspaceFileDraft = workspaceFileDraftRequested
    ? WorkspaceFileDraftRunSchema.safeParse(
        run.configSnapshot.workspaceFileDraft,
      )
    : null;
  if (
    workspaceChatRequested &&
    (!storedWorkspaceChat?.success ||
      !storedWorkspaceChatTarget?.success ||
      !workspaceChatTargetMatchesVerifiedConfiguration({
        workspaceChat: run.configSnapshot.workspaceChat,
        verifiedTarget: run.configSnapshot.workspaceChatTarget ?? null,
      }) ||
      optimizationRequested ||
      controlledEvaluationRequested ||
      !OptimizerProviderIdSchema.safeParse(run.provider).success ||
      run.purpose !== "optimizer")
  ) {
    await failQueuedRun(
      projectId,
      runId,
      "WORKSPACE_CHAT_CONFIG_INVALID",
      "Workspace chat configuration is invalid; no provider request was sent.",
    );
    return;
  }
  if (
    workspaceChatRequested &&
    hasWorkspaceSourceManifest &&
    !storedWorkspaceSourceManifest?.success
  ) {
    await failQueuedRun(
      projectId,
      runId,
      "WORKSPACE_SOURCE_MANIFEST_INVALID",
      "The frozen Workspace source manifest is invalid; no provider request was sent.",
    );
    return;
  }
  if (workspaceChatRequested && !storedWorkspaceSourceManifest?.success) {
    await failQueuedRun(
      projectId,
      runId,
      "WORKSPACE_SOURCE_MANIFEST_MISSING",
      "This queued Workspace run has no frozen source manifest; no provider request was sent.",
    );
    return;
  }
  const workspaceSourceManifest: WorkspaceSourceManifest | null =
    storedWorkspaceSourceManifest?.success
      ? storedWorkspaceSourceManifest.data
      : null;
  if (workspaceSourceManifest) {
    const selectedSourceIds = [...storedSelection.data.sourceIds].sort();
    const manifestSourceIds = workspaceSourceManifest.sources
      .map((source) => source.documentId)
      .sort();
    if (
      JSON.stringify(selectedSourceIds) !== JSON.stringify(manifestSourceIds)
    ) {
      await failQueuedRun(
        projectId,
        runId,
        "WORKSPACE_SOURCE_MANIFEST_SELECTION_MISMATCH",
        "The frozen Workspace source manifest does not match the selected sources; no provider request was sent.",
      );
      return;
    }
    if (
      !(await isWorkspaceSourceManifestCurrent(
        db,
        projectId,
        workspaceSourceManifest,
      ))
    ) {
      await failQueuedRun(
        projectId,
        runId,
        "WORKSPACE_SOURCE_MANIFEST_CHANGED",
        "A selected source version or sharing permission changed after this run was created; no provider request was sent.",
      );
      return;
    }
  }
  let verifiedFileDraftPrompt: { task: string; fileText: string } | null = null;
  if (
    workspaceFileDraftRequested &&
    (!storedWorkspaceFileDraft?.success ||
      !TargetProviderIdSchema.safeParse(run.provider).success ||
      run.purpose !== "target" ||
      storedSelection.data.strategy !== "lexical" ||
      storedSelection.data.sourceIds.length !== 0 ||
      (storedSelection.data.snapshotId ?? null) !== null)
  ) {
    await failQueuedRun(
      projectId,
      runId,
      "WORKSPACE_FILE_DRAFT_CONFIG_INVALID",
      "The file-draft configuration or retrieval selection is invalid; no provider request was sent.",
    );
    return;
  }
  if (workspaceFileDraftRequested && storedWorkspaceFileDraft?.success) {
    if (!run.promptVersionId) {
      await failQueuedRun(
        projectId,
        runId,
        "WORKSPACE_FILE_DRAFT_PROMPT_INVALID",
        "The canonical file-draft prompt is missing; no provider request was sent.",
      );
      return;
    }
    const [fileDraftPromptVersion] = await db
      .select({ text: schema.promptVersions.text })
      .from(schema.promptVersions)
      .where(
        and(
          eq(schema.promptVersions.projectId, projectId),
          eq(schema.promptVersions.id, run.promptVersionId),
        ),
      )
      .limit(1);
    verifiedFileDraftPrompt = fileDraftPromptVersion
      ? parseFileDraftPromptForOptimization(
          fileDraftPromptVersion.text,
          storedWorkspaceFileDraft.data.snapshotHash,
        )
      : null;
    if (!verifiedFileDraftPrompt) {
      await failQueuedRun(
        projectId,
        runId,
        "WORKSPACE_FILE_DRAFT_PROMPT_INVALID",
        "The canonical file-draft prompt or snapshot hash is invalid; no provider request was sent.",
      );
      return;
    }
  }
  if (
    controlledEvaluationRequested &&
    (!storedControlledEvaluation?.success ||
      optimizationRequested ||
      !TargetProviderIdSchema.safeParse(run.provider).success ||
      run.purpose !== "target" ||
      !isControlledEvaluationConfigurationValid(
        storedControlledEvaluation.data,
      ) ||
      storedControlledEvaluation.data.arms.some(
        (arm) =>
          arm.requestedModel !== run.requestedModel ||
          arm.reasoningEffort !==
            (typeof run.configSnapshot.reasoningEffort === "string"
              ? run.configSnapshot.reasoningEffort
              : null),
      ))
  ) {
    await failQueuedRun(
      projectId,
      runId,
      "CONTROLLED_EVALUATION_CONFIG_INVALID",
      "The controlled evaluation snapshot is invalid; no provider request was sent.",
    );
    return;
  }
  const storedExecutionSnapshot =
    optimizationRequested &&
    Object.hasOwn(run.configSnapshot, "optimizationExecutionSnapshot")
      ? OptimizationFrozenExecutionSnapshotSchema.safeParse(
          run.configSnapshot.optimizationExecutionSnapshot,
        )
      : null;
  if (
    optimizationRequested &&
    (!storedOptimization?.success ||
      !TargetProviderIdSchema.safeParse(run.provider).success ||
      run.purpose !== "target")
  ) {
    await failQueuedRun(
      projectId,
      runId,
      "PROMPT_OPTIMIZATION_CONFIG_INVALID",
      "Optimization requires a valid bounded request and a verified main target.",
    );
    return;
  }
  if (storedExecutionSnapshot && !storedExecutionSnapshot.success) {
    await failQueuedRun(
      projectId,
      runId,
      "PROMPT_OPTIMIZATION_CONFIG_INVALID",
      "The frozen optimization execution snapshot is invalid; no provider request was sent.",
    );
    return;
  }
  let frozenExecutionSnapshot = storedExecutionSnapshot?.success
    ? (storedExecutionSnapshot.data as OptimizationFrozenExecutionSnapshot)
    : undefined;
  const optimizationSourceIds =
    frozenExecutionSnapshot?.sourceIds ?? storedSelection.data.sourceIds;
  const optimizationRetrievalStrategy =
    frozenExecutionSnapshot?.retrievalStrategy ??
    concreteRetrievalStrategy(storedSelection.data.strategy);
  const frozenOptimizerSelection = resolveFrozenOptimizerSelection({
    configSnapshot: run.configSnapshot,
    runProvider: run.provider,
    runRequestedModel: run.requestedModel,
    providerConnectionId: run.providerConnectionId,
    workspaceChat: workspaceChatRequested,
    needsSecondaryOptimizer:
      optimizationRequested || workspaceFileDraftRequested,
  });
  try {
    assertRunSourceSelectionAllowed(
      optimizationRequested
        ? (frozenOptimizerSelection?.provider ?? "")
        : controlledEvaluationRequested
          ? "campus_gateway"
          : run.provider,
      controlledEvaluationRequested && storedControlledEvaluation?.success
        ? storedControlledEvaluation.data.arms.flatMap(
            (arm) => arm.retrieval.sourceIds,
          )
        : optimizationSourceIds,
    );
  } catch (error) {
    if (!(error instanceof WorkerSourcePolicyError)) throw error;
    await failQueuedRun(
      projectId,
      runId,
      error.code,
      "Campus retrieval sources cannot be sent to this provider.",
    );
    return;
  }

  const providerPolicy = providerPurposePolicy(run.provider, run.purpose);
  if (!providerPolicy.supported) {
    await pauseRun(projectId, runId, "provider_purpose_not_allowed");
    return;
  }
  if (!providerPolicy.executable) {
    await pauseRun(projectId, runId, "provider_unverified");
    return;
  }

  if (!run.providerConnectionId) {
    await pauseRun(projectId, runId, "provider_unverified");
    return;
  }

  const [connection] = await db
    .select({
      id: schema.providerConnections.id,
      provider: schema.providerConnections.provider,
      role: schema.providerConnections.role,
      connectionStatus: schema.providerConnections.connectionStatus,
      requestedModel: schema.providerConnections.requestedModel,
      capabilitySnapshot: schema.providerConnections.capabilitySnapshot,
    })
    .from(schema.providerConnections)
    .where(
      and(
        eq(schema.providerConnections.projectId, projectId),
        eq(schema.providerConnections.id, run.providerConnectionId),
      ),
    )
    .limit(1);
  const mainOptimizerProvider = OptimizerProviderIdSchema.safeParse(
    run.provider,
  );
  const currentMainCredentialFingerprint = mainOptimizerProvider.success
    ? optimizerCredentialFingerprintFromEnvironment(mainOptimizerProvider.data)
    : null;
  if (
    !connection ||
    !providerConnectionMatchesPolicy(
      run.provider,
      run.requestedModel,
      providerPolicy,
      mainOptimizerProvider.success
        ? {
            ...connection,
            credentialFingerprint: optimizerCredentialFingerprintFromSnapshot(
              connection.capabilitySnapshot,
            ),
          }
        : connection,
      currentMainCredentialFingerprint,
    )
  ) {
    await pauseRun(projectId, runId, "provider_unverified");
    return;
  }
  let campusOptimizerConnection: {
    id: string;
    provider: string;
    role: string;
    connectionStatus: string;
    requestedModel: string | null;
    capabilitySnapshot: unknown;
  } | null = null;
  let optimizerModel: string | null = null;
  const optimizerProvider = frozenOptimizerSelection?.provider ?? null;
  const needsOptimizer =
    Boolean(storedOptimization?.success) ||
    workspaceFileDraftRequested ||
    workspaceChatRequested;
  if (needsOptimizer) {
    optimizerModel = frozenOptimizerSelection?.model ?? null;
    const currentCredentialFingerprint = optimizerProvider
      ? optimizerCredentialFingerprintFromEnvironment(optimizerProvider)
      : null;
    const connectionId =
      frozenOptimizerSelection?.connectionId ??
      (workspaceChatRequested ? run.providerConnectionId : null);
    const [optimizerConnection] = workspaceChatRequested
      ? [connection]
      : await db
          .select({
            id: schema.providerConnections.id,
            provider: schema.providerConnections.provider,
            role: schema.providerConnections.role,
            connectionStatus: schema.providerConnections.connectionStatus,
            requestedModel: schema.providerConnections.requestedModel,
            capabilitySnapshot: schema.providerConnections.capabilitySnapshot,
          })
          .from(schema.providerConnections)
          .where(
            and(
              eq(schema.providerConnections.projectId, projectId),
              ...(connectionId
                ? [eq(schema.providerConnections.id, connectionId)]
                : [
                    eq(
                      schema.providerConnections.provider,
                      optimizerProvider ?? "campus_gateway",
                    ),
                    eq(schema.providerConnections.role, "optimizer"),
                    eq(
                      schema.providerConnections.requestedModel,
                      optimizerModel ?? "",
                    ),
                  ]),
            ),
          )
          .limit(1);
    campusOptimizerConnection = optimizerConnection ?? null;
    const optimizerPolicy = optimizerProvider
      ? providerPurposePolicy(optimizerProvider, "optimizer")
      : providerPurposePolicy("campus_gateway", "optimizer");
    const connectionFingerprint = optimizerConnection
      ? optimizerCredentialFingerprintFromSnapshot(
          optimizerConnection.capabilitySnapshot,
        )
      : null;
    const frozenFingerprintMatches = Boolean(
      frozenOptimizerSelection?.credentialFingerprint === null ||
      frozenOptimizerSelection?.credentialFingerprint === undefined ||
      frozenOptimizerSelection.credentialFingerprint ===
        currentCredentialFingerprint,
    );
    const optimizerVerificationMatches =
      optimizerProvider === "campus_gateway"
        ? Boolean(
            process.env.PROMPTLAB_CAMPUS_API_KEY?.trim() &&
            optimizerModel &&
            campusVerificationMatchesConfiguration(
              optimizerConnection?.capabilitySnapshot,
              {
                apiKey: process.env.PROMPTLAB_CAMPUS_API_KEY.trim(),
                requestedModel: optimizerModel,
              },
            ),
          )
        : (() => {
            const snapshot = optimizerConnection?.capabilitySnapshot;
            const verification =
              typeof snapshot === "object" &&
              snapshot !== null &&
              !Array.isArray(snapshot) &&
              typeof (snapshot as Record<string, unknown>)
                .optimizerVerification === "object" &&
              (snapshot as Record<string, unknown>).optimizerVerification !==
                null
                ? ((snapshot as Record<string, unknown>)
                    .optimizerVerification as Record<string, unknown>)
                : null;
            return Boolean(
              verification?.status === "verified" &&
              verification.provider === optimizerProvider &&
              verification.requestedModel === optimizerModel &&
              verification.credentialFingerprint ===
                currentCredentialFingerprint,
            );
          })();
    if (
      !optimizerProvider ||
      !optimizerModel ||
      !optimizerModelIsConfigured(optimizerProvider, optimizerModel) ||
      !currentCredentialFingerprint ||
      !frozenFingerprintMatches ||
      !campusOptimizerConnection ||
      !frozenOptimizerConnectionMatches({
        selection: frozenOptimizerSelection!,
        connection: campusOptimizerConnection,
        currentCredentialFingerprint,
      }) ||
      !providerConnectionMatchesPolicy(
        optimizerProvider,
        optimizerModel,
        optimizerPolicy,
        {
          ...campusOptimizerConnection,
          credentialFingerprint: connectionFingerprint,
        },
        currentCredentialFingerprint,
      ) ||
      !optimizerVerificationMatches
    ) {
      await pauseRun(
        projectId,
        runId,
        "optimizer_unverified",
        "Koneksi optimizer tidak lagi cocok dengan provider, model, kredensial, dan koneksi yang dibekukan. Tidak ada inference yang dikirim.",
      );
      return;
    }
  }
  let codexRuntime: PreparedTarget | null = null;
  const runTargetProvider: TargetProviderId =
    run.provider === "claude_cli" || run.provider === "vllm_local"
      ? run.provider
      : "codex_app_server";
  if (run.provider === "campus_gateway") {
    const apiKey = process.env.PROMPTLAB_CAMPUS_API_KEY?.trim();
    if (
      !apiKey ||
      !optimizerModelIsConfigured("campus_gateway", run.requestedModel) ||
      !campusVerificationMatchesConfiguration(connection.capabilitySnapshot, {
        apiKey,
        requestedModel: run.requestedModel,
      })
    ) {
      await pauseRun(projectId, runId, "provider_unverified");
      return;
    }
  } else if (
    run.purpose === "target" &&
    (run.provider === "codex_app_server" ||
      run.provider === "claude_cli" ||
      run.provider === "vllm_local")
  ) {
    try {
      codexRuntime = await prepareTarget(
        run.provider,
        connection.capabilitySnapshot,
        run.requestedModel,
        typeof run.configSnapshot.reasoningEffort === "string"
          ? run.configSnapshot.reasoningEffort
          : undefined,
        storedOptimization?.success
          ? storedOptimization.data.targetSelection
          : undefined,
        frozenExecutionSnapshot?.targetSelection,
      );
    } catch (error) {
      const reason =
        error instanceof CodexProviderError
          ? error.code
          : "provider_auth_required";
      await pauseRun(
        projectId,
        runId,
        reason,
        reason === "codex_reasoning_effort_unavailable"
          ? `Katalog ${targetLabel(run.provider)} aktif tidak mendukung effort yang dipilih atau diwajibkan kebijakan Auto. Pilih model lain atau effort yang tercantum. Tidak ada generasi target yang dikirim.`
          : "Provider tidak siap saat job diproses. Tidak ada inference yang dikirim.",
      );
      return;
    }
  } else if (!(run.purpose === "optimizer" && mainOptimizerProvider.success)) {
    // API optimizer runs (including Claude Code) were verified against the
    // current credential fingerprint above.
    await pauseRun(projectId, runId, "provider_purpose_not_allowed");
    return;
  }
  if (frozenExecutionSnapshot && codexRuntime?.targetSelection) {
    frozenExecutionSnapshot = {
      ...frozenExecutionSnapshot,
      targetSelection: codexRuntime.targetSelection,
    };
  }
  if (!run.promptVersionId) {
    await codexRuntime?.session.close();
    await pauseRun(projectId, runId, "prompt_version_missing");
    return;
  }
  const [prompt] = await db
    .select({
      promptId: schema.promptVersions.promptId,
      version: schema.promptVersions.version,
      text: schema.promptVersions.text,
      invariants: schema.promptVersions.invariantDefinition,
    })
    .from(schema.promptVersions)
    .where(
      and(
        eq(schema.promptVersions.projectId, projectId),
        eq(schema.promptVersions.id, run.promptVersionId),
      ),
    )
    .limit(1);
  if (!prompt) {
    await codexRuntime?.session.close();
    await pauseRun(projectId, runId, "prompt_version_missing");
    return;
  }
  let controlledCandidatePrompt: string | null = null;
  if (storedControlledEvaluation?.success) {
    const controlled = storedControlledEvaluation.data;
    const [candidatePrompt] = await db
      .select({
        promptId: schema.promptVersions.promptId,
        text: schema.promptVersions.text,
      })
      .from(schema.promptVersions)
      .where(
        and(
          eq(schema.promptVersions.projectId, projectId),
          eq(schema.promptVersions.id, controlled.candidatePromptVersionId),
        ),
      )
      .limit(1);
    if (
      prompt.promptId !== controlled.promptId ||
      sha256Text(prompt.text) !== controlled.baselinePromptHash ||
      !candidatePrompt ||
      candidatePrompt.promptId !== controlled.promptId ||
      candidatePrompt.text === prompt.text ||
      sha256Text(candidatePrompt.text) !== controlled.candidatePromptHash
    ) {
      await codexRuntime?.session.close();
      await failQueuedRun(
        projectId,
        runId,
        "CONTROLLED_EVALUATION_PROMPT_SNAPSHOT_MISMATCH",
        "A saved baseline or candidate prompt no longer matches the frozen evaluation configuration.",
      );
      return;
    }
    controlledCandidatePrompt = candidatePrompt.text;
  }

  const attempt = await db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      )
      .for("update");
    if (!lockedRun || lockedRun.status !== "queued") return null;
    const [attemptNumber] = await tx
      .select({ value: max(schema.modelAttempts.attemptNumber) })
      .from(schema.modelAttempts)
      .where(
        and(
          eq(schema.modelAttempts.projectId, projectId),
          eq(schema.modelAttempts.runId, runId),
        ),
      );
    const [created] = await tx
      .insert(schema.modelAttempts)
      .values({
        projectId,
        runId,
        attemptNumber: (attemptNumber?.value ?? 0) + 1,
        provider: run.provider,
        purpose: run.purpose,
        requestedModel: codexRuntime?.resolvedModel ?? run.requestedModel,
        status: "running",
        startedAt: new Date(),
      })
      .returning({ id: schema.modelAttempts.id });
    if (!created) throw new Error("Model attempt insert returned no row");
    await tx
      .update(schema.runs)
      .set({
        status: "running",
        startedAt: new Date(),
        errorCode: null,
        errorSummary: null,
      })
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      );
    const [last] = await tx
      .select({ sequence: max(schema.runEvents.sequence) })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, projectId),
          eq(schema.runEvents.runId, runId),
        ),
      );
    await tx.insert(schema.runEvents).values({
      projectId,
      runId,
      sequence: (last?.sequence ?? 0) + 1,
      eventType: "run.status",
      attemptId: created.id,
      payload: {
        status: "running",
        provider: run.provider,
        requestedModel: run.requestedModel,
        targetModel: codexRuntime?.resolvedModel ?? run.requestedModel,
        ...(codexRuntime?.sentReasoningEffort
          ? { reasoningEffort: codexRuntime.sentReasoningEffort }
          : {}),
      },
    });
    return created;
  });
  if (!attempt) {
    await codexRuntime?.session.close();
    return;
  }

  const statusWatcher = startRunStatusWatcher(async () => {
    const [latestRun] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      )
      .limit(1);
    return latestRun?.status ?? null;
  });
  let retrievalCompleted = false;
  let activeRemoteRequest: {
    provider: OptimizerProviderId | "codex_app_server";
    stage: string;
  } | null = null;
  try {
    await statusWatcher.initialCheck;
    assertRunActive(statusWatcher.signal);
    if (workspaceChatRequested) {
      // Agen v4: Pahami, kumpulkan bukti, jawab. Lihat workspace-v4.ts.
      retrievalCompleted = true;
      const targetConfiguration = storedWorkspaceChatTarget!.data;
      const selectedSourceIds = [...storedSelection.data.sourceIds];
      const requestedRetrievalStrategy = storedSelection.data.strategy;
      if (!workspaceSourceManifest) {
        throw new Error("WORKSPACE_SOURCE_MANIFEST_MISSING");
      }
      const graphSnapshotId = storedSelection.data.snapshotId ?? null;
      if (
        requestedRetrievalStrategy === "graph" &&
        selectedSourceIds.length > 0 &&
        !graphSnapshotId
      ) {
        throw new Error("WORKSPACE_CHAT_GRAPH_RETRIEVAL_UNAVAILABLE");
      }
      const senopatiModel =
        optimizerModel ??
        targetConfiguration?.requestedModel ??
        run.requestedModel;
      const senopati = optimizerChatProviderFromEnvironment(
        "vllm_local",
        senopatiModel,
      );
      if (!senopati) throw new Error("OPTIMIZER_CONNECTION_MISSING");
      const answerMode: AnswerMode =
        targetConfiguration?.reasoningEffortMode === "auto" ||
        !targetConfiguration?.reasoningEffort
          ? "auto"
          : targetConfiguration.reasoningEffort === "thinking"
            ? "thinking"
            : "none";
      const outputBudget = Number(
        process.env.PROMPTLAB_VLLM_OUTPUT_TOKEN_BUDGET?.trim() || 1536,
      );
      const sourceNames = selectedSourceIds.length
        ? (
            await db
              .select({ displayName: schema.documents.displayName })
              .from(schema.documents)
              .where(
                and(
                  eq(schema.documents.projectId, projectId),
                  inArray(schema.documents.id, selectedSourceIds),
                ),
              )
          ).map((row) => row.displayName)
        : [];
      const workspaceChatTraceSteps: WorkspaceChatTraceStep[] = [];
      const appendWorkspaceChatEvent = async (
        eventType:
          "agent.action" | "tool.started" | "tool.completed" | "usage.snapshot",
        payload: Record<string, unknown>,
      ) => {
        const inserted = await db.transaction(async (tx) => {
          const [lockedRun] = await tx
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .for("update");
          if (lockedRun?.status !== "running") return false;
          const [lastEvent] = await tx
            .select({ sequence: max(schema.runEvents.sequence) })
            .from(schema.runEvents)
            .where(
              and(
                eq(schema.runEvents.projectId, projectId),
                eq(schema.runEvents.runId, runId),
              ),
            );
          await tx.insert(schema.runEvents).values({
            projectId,
            runId,
            sequence: (lastEvent?.sequence ?? 0) + 1,
            eventType,
            attemptId: attempt.id,
            payload: { mode: "workspace_chat", ...payload },
          });
          appendTraceStep(workspaceChatTraceSteps, eventType, payload);
          return true;
        });
        if (!inserted) {
          const [latest] = await db
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .limit(1);
          throw new RunNoLongerActiveError(latest?.status ?? null);
        }
      };
      // Thinking with a 60000 token cap takes up to about 9 minutes in the
      // benchmark, after the two direct attempts. Each call has its own timeout.
      const workspaceSignal = AbortSignal.any([
        statusWatcher.signal,
        AbortSignal.timeout(30 * 60 * 1_000),
      ]);
      let pahamiCallCount = 0;
      let answerCallCount = 0;
      const blockStartedAt = performance.now();
      const callLog: {
        label: string;
        inputTokens: number | null;
        outputTokens: number | null;
        seconds: number;
        stop: string;
        thinking: boolean;
      }[] = [];
      // Jejak kegiatan hanya untuk tampilan. Dicatat dari hasil yang sudah ada,
      // tanpa panggilan model tambahan dan tidak masuk ke prompt.
      const trace = new TraceRecorder(async (step) => {
        await appendWorkspaceChatEvent("agent.action", {
          phase: "step",
          step,
        });
      });
      const workspaceEngine = storedWorkspaceChat?.success
        ? (storedWorkspaceChat.data.engine ?? "agent")
        : "agent";
      let latestResponse: {
        responseModel: string | null;
        responseId: string | null;
        responseHash: string;
      } | null = null;
      const evidencePacks: WorkspaceTargetEvidencePack[] = [];
      let effectiveRetrievalStrategy:
        "none" | "lexical" | "graph" | "full_context" | "hybrid" = "none";
      let retrievalRouteReason: string | null = selectedSourceIds.length
        ? "pahami_no_documents_needed"
        : "no_sources_selected";
      let evidenceContext: ReturnType<
        typeof buildWorkspaceEvidenceTargetContext
      > | null = null;

      const streamChat = v4StreamChatFromEnvironment(senopatiModel);
      const reportedMetric = (value: number | null, observedAt: string) =>
        value === null
          ? ({
              status: "unknown",
              value: null,
              reason: "vllm_stream_usage_missing",
            } satisfies UsageMetric)
          : ({
              status: "reported",
              value,
              observedAt,
              method: "vllm_stream_usage",
            } satisfies UsageMetric);
      const recordStreamCall = async (
        label: string,
        request: StreamChatRequest,
        call: StreamChatResult,
      ) => {
        assertRunActive(workspaceSignal);
        answerCallCount += 1;
        callLog.push({
          label,
          inputTokens: call.promptTokens,
          outputTokens: call.outTokens,
          seconds: call.seconds,
          stop: call.stop,
          thinking: request.think,
        });
        await trace.llm(label, request, call);
        const observedAt = new Date().toISOString();
        const inputText = request.messages
          .map((message) => message.content)
          .join("\n\n");
        const usage = optimizationUsage(
          reportedMetric(call.promptTokens, observedAt),
          reportedMetric(call.outTokens, observedAt),
          inputText,
          call.content,
          observedAt,
        );
        latestResponse = {
          responseModel: senopatiModel,
          responseId: null,
          responseHash: sha256Text(call.content),
        };
        await storeOptimizationUsage({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: "vllm_local",
          purpose: "target",
          responseId: null,
          usage,
          observedAt,
        });
        await appendWorkspaceChatEvent("usage.snapshot", {
          provider: "vllm_local",
          purpose: "target",
          stage: label,
          responseModel: senopatiModel,
          responseId: null,
          elapsedMs: Math.round(call.seconds * 1_000),
          stop: call.stop,
          thinking: request.think,
          maxTokens: call.maxTokens,
          usage: usageSnapshotForOptimization(usage, null),
        });
      };
      const solvers = streamChat
        ? createV4Solvers({
            streamChat,
            sandbox: sandboxFromEnvironment(),
            signal: workspaceSignal,
            emit: async (phase, payload) => {
              await trace.event(phase, payload);
              await appendWorkspaceChatEvent("agent.action", {
                phase,
                ...payload,
              });
            },
            onCall: recordStreamCall,
          })
        : undefined;
      activeRemoteRequest = null;
      if (workspaceEngine === "baseline" && !streamChat) {
        throw new Error("OPTIMIZER_CONNECTION_MISSING");
      }
      const result =
        workspaceEngine === "baseline" && streamChat
          ? await runWorkspaceBaseline({
              promptText: prompt.text,
              thinking: answerMode === "thinking",
              chat: streamChat,
              signal: workspaceSignal,
              onCall: recordStreamCall,
              emit: async (phase, payload) => {
                await trace.event(phase, payload);
                await appendWorkspaceChatEvent("agent.action", {
                  phase,
                  ...payload,
                });
              },
            })
          : await runWorkspaceV4({
              promptText: prompt.text,
              sourceNames,
              answerMode,
              outputBudget,
              ...(solvers ? { solvers } : {}),
              emit: async (phase, payload) => {
                await trace.event(phase, payload);
                await appendWorkspaceChatEvent("agent.action", {
                  phase,
                  ...payload,
                });
              },
              complete: async (request) => {
                assertRunActive(workspaceSignal);
                const purpose =
                  request.stage === "pahami" ? "optimizer" : "target";
                const started = performance.now();
                activeRemoteRequest = {
                  provider: "vllm_local",
                  stage:
                    request.stage === "pahami"
                      ? "workspace_chat_pahami"
                      : "workspace_chat_answer",
                };
                const completion = await senopati.complete(
                  {
                    model: senopatiModel,
                    purpose,
                    messages: request.messages,
                    maxOutputTokens: request.maxOutputTokens,
                    enableThinking: request.enableThinking,
                    temperature: request.temperature,
                    topP: request.topP,
                    topK: request.topK,
                    presencePenalty: request.presencePenalty,
                    ...(request.jsonSchema
                      ? {
                          jsonSchema: request.jsonSchema,
                          ...(request.jsonSchemaName
                            ? { jsonSchemaName: request.jsonSchemaName }
                            : {}),
                        }
                      : {}),
                  },
                  { signal: workspaceSignal },
                );
                activeRemoteRequest = null;
                if (request.stage === "pahami") pahamiCallCount += 1;
                else answerCallCount += 1;
                callLog.push({
                  label: request.stage,
                  inputTokens: completion.usage.inputTokens.value ?? null,
                  outputTokens: completion.usage.outputTokens.value ?? null,
                  seconds: (performance.now() - started) / 1_000,
                  stop: "done",
                  thinking: Boolean(request.enableThinking),
                });
                await trace.completion({
                  stage: request.stage,
                  messages: request.messages,
                  answer: completion.text,
                  seconds: (performance.now() - started) / 1_000,
                  inputTokens: completion.usage.inputTokens.value ?? null,
                  outputTokens: completion.usage.outputTokens.value ?? null,
                  thinking: Boolean(request.enableThinking),
                  sampling: describeSampling({
                    think: Boolean(request.enableThinking),
                    temperature: request.temperature,
                    topP: request.topP,
                    maxTokens: request.maxOutputTokens,
                    presencePenalty: request.presencePenalty,
                  }),
                });
                latestResponse = {
                  responseModel: completion.responseModel,
                  responseId: completion.responseId,
                  responseHash: sha256Text(completion.text),
                };
                const observedAt = completion.observedAt;
                await storeOptimizationUsage({
                  projectId,
                  runId,
                  attemptId: attempt.id,
                  provider: "vllm_local",
                  purpose,
                  responseId: completion.responseId,
                  usage: optimizationUsage(
                    completion.usage.inputTokens,
                    completion.usage.outputTokens,
                    request.messages
                      .map((message) => message.content)
                      .join("\n\n"),
                    completion.text,
                    observedAt,
                  ),
                  observedAt,
                });
                await appendWorkspaceChatEvent("usage.snapshot", {
                  provider: "vllm_local",
                  purpose,
                  stage: request.stage,
                  responseModel: completion.responseModel,
                  responseId: completion.responseId,
                  elapsedMs: Math.round(performance.now() - started),
                  usage: completion.usage,
                });
                return { text: completion.text };
              },
              search: async (queries) => {
                for (const query of queries) {
                  assertRunActive(workspaceSignal);
                  await appendWorkspaceChatEvent("tool.started", {
                    toolName: "search_knowledge",
                    retrievalInitiatedBy: "planner",
                  });
                  const attempts = await retrieveWorkspaceTargetSourceContext({
                    db,
                    projectId,
                    sourceIds: selectedSourceIds,
                    sourceManifest: workspaceSourceManifest,
                    requestedStrategy: requestedRetrievalStrategy,
                    originalTask: query,
                    limit: 6,
                    graphSnapshotId,
                    runId,
                    maxEstimatedContextTokens:
                      GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
                    embeddingAdapter: campusEmbeddingRuntime.provider,
                    embeddingRequestedModel:
                      campusEmbeddingRuntime.requestedModel,
                    embeddingUnavailableReason:
                      campusEmbeddingRuntime.unavailableReason,
                  });
                  let found = 0;
                  for (const item of attempts) {
                    evidencePacks.push(
                      createWorkspaceTargetEvidencePack(
                        item.retrieval,
                        requestedRetrievalStrategy,
                        item.fallbackReason,
                      ),
                    );
                    found += item.retrieval.evidence.length;
                    effectiveRetrievalStrategy = item.retrieval.strategyUsed;
                  }
                  const last = attempts.at(-1)?.retrieval;
                  retrievalRouteReason = "pahami_search_queries";
                  await trace.retrieve({
                    queries: [query],
                    found,
                    strategy: effectiveRetrievalStrategy,
                    requestedStrategy: requestedRetrievalStrategy,
                    fallbackReason: attempts.at(-1)?.fallbackReason ?? null,
                    sources: attempts.flatMap((item) =>
                      item.retrieval.evidence.map((evidence) => ({
                        name: evidence.documentName,
                        page: evidence.pageNumber,
                        kind: evidence.kind,
                        quote: evidence.quote,
                      })),
                    ),
                  });
                  await appendWorkspaceChatEvent("agent.action", {
                    phase: "knowledge_retrieval",
                    strategyRequested: requestedRetrievalStrategy,
                    strategyUsed: effectiveRetrievalStrategy,
                    retrievalReason: retrievalRouteReason,
                    retrievalInitiatedBy: "planner",
                    ...(attempts.at(-1)?.fallbackReason
                      ? { fallbackReason: attempts.at(-1)!.fallbackReason }
                      : {}),
                    evidenceCount: found,
                    pathCount: last?.paths.length ?? 0,
                    estimatedContextTokens: last?.estimatedContextTokens ?? 0,
                    summary: "Senopati mencari di sumber terpilih.",
                  });
                  await appendWorkspaceChatEvent("tool.completed", {
                    toolName: "search_knowledge",
                    retrievalInitiatedBy: "planner",
                    resultSummary: { available: true, resultCount: found },
                  });
                }
                evidenceContext = buildWorkspaceEvidenceTargetContext({
                  prompt: "",
                  requestedStrategy: requestedRetrievalStrategy,
                  sourceIds: selectedSourceIds,
                  graphSnapshotId:
                    effectiveRetrievalStrategy === "graph"
                      ? graphSnapshotId
                      : null,
                  evidencePacks,
                  retrievalReason: retrievalRouteReason,
                });
                return {
                  text: evidenceContext.text || null,
                  evidenceCount: evidenceContext.evidence.length,
                };
              },
            });
      assertRunActive(statusWatcher.signal);
      if (
        selectedSourceIds.length > 0 &&
        !(await isWorkspaceSourceManifestCurrent(
          db,
          projectId,
          workspaceSourceManifest,
        ))
      ) {
        throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
      }
      const clarification =
        result.outcome === "clarification_required"
          ? result.clarification
          : null;
      const outcome = result.outcome;
      const answer = result.answer;
      await trace.final({
        answer,
        seconds: (performance.now() - blockStartedAt) / 1_000,
        calls: callLog.length,
        inputTokens: callLog.reduce(
          (sum, item) => sum + (item.inputTokens ?? 0),
          0,
        ),
        outputTokens: callLog.reduce(
          (sum, item) => sum + (item.outputTokens ?? 0),
          0,
        ),
        badge:
          result.outcome === "answered" && result.solver
            ? result.solver.badge
            : null,
      });
      const finalEvidence = evidenceContext as ReturnType<
        typeof buildWorkspaceEvidenceTargetContext
      > | null;
      const finalResponse = latestResponse as {
        responseModel: string | null;
        responseId: string | null;
        responseHash: string;
      } | null;
      const completedAt = new Date();
      const finalTransition = await db.transaction(async (tx) => {
        const [lockedRun] = await tx
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.id, runId),
            ),
          )
          .for("update");
        return transitionWhileRunIsActive(
          lockedRun?.status ?? null,
          async () => {
            await tx
              .update(schema.modelAttempts)
              .set({
                status: "succeeded",
                responseModel: finalResponse?.responseModel ?? null,
                providerResponseId: finalResponse?.responseId ?? null,
                remoteOutcomeKnown: true,
                finishedAt: completedAt,
              })
              .where(
                and(
                  eq(schema.modelAttempts.projectId, projectId),
                  eq(schema.modelAttempts.id, attempt.id),
                ),
              );
            await tx
              .update(schema.runs)
              .set({
                status: "succeeded",
                responseModel:
                  finalResponse?.responseModel ?? run.requestedModel,
                finishedAt: completedAt,
              })
              .where(
                and(
                  eq(schema.runs.projectId, projectId),
                  eq(schema.runs.id, runId),
                  eq(schema.runs.status, "running"),
                ),
              );
            const [lastEvent] = await tx
              .select({ sequence: max(schema.runEvents.sequence) })
              .from(schema.runEvents)
              .where(
                and(
                  eq(schema.runEvents.projectId, projectId),
                  eq(schema.runEvents.runId, runId),
                ),
              );
            await tx.insert(schema.runEvents).values({
              projectId,
              runId,
              sequence: (lastEvent?.sequence ?? 0) + 1,
              eventType: "run.completed",
              attemptId: attempt.id,
              payload: {
                status: "succeeded",
                mode: "workspace_chat",
                text: answer,
                workspaceChat: {
                  agentVersion: "v4",
                  engine: workspaceEngine,
                  activityTrace: { steps: trace.steps, dropped: trace.dropped },
                  metrics: {
                    elapsedMs: Math.round(performance.now() - blockStartedAt),
                    modelCalls: callLog.length,
                    inputTokens: callLog.reduce(
                      (sum, item) => sum + (item.inputTokens ?? 0),
                      0,
                    ),
                    outputTokens: callLog.reduce(
                      (sum, item) => sum + (item.outputTokens ?? 0),
                      0,
                    ),
                    calls: callLog.slice(0, 40).map((item) => ({
                      ...item,
                      seconds: Math.round(item.seconds * 10) / 10,
                    })),
                  },
                  taskSpec:
                    workspaceEngine === "baseline"
                      ? null
                      : {
                          source: result.specSource,
                          route: result.spec.route,
                          task: result.spec.task,
                          givens: result.spec.givens,
                          answerFormat: result.spec.answer_format,
                          needsDocuments: result.spec.needs_documents,
                          searchQueries: result.spec.search_queries,
                          difficulty: result.spec.difficulty,
                          confidence: result.spec.confidence,
                          language: result.spec.language,
                        },
                  retrievalStrategy: requestedRetrievalStrategy,
                  effectiveRetrievalStrategy,
                  retrievalReason: retrievalRouteReason,
                  sourceIds: selectedSourceIds,
                  graphSnapshotId:
                    effectiveRetrievalStrategy === "graph"
                      ? (finalEvidence?.snapshotId ?? graphSnapshotId)
                      : null,
                  graphEvidenceStatus: "not_requested",
                  graphEvidence: [],
                  graphTraceIds: [],
                  trace: compactTrace(workspaceChatTraceSteps),
                  retrievalEvidenceStatus:
                    finalEvidence?.status ??
                    (selectedSourceIds.length
                      ? "retrieval_not_run"
                      : "not_requested"),
                  retrievalEvidence: finalEvidence?.evidence ?? [],
                  retrievalTraceIds: finalEvidence?.traceIds ?? [],
                  clarification,
                  recommendation: null,
                  optimizerProvider: "vllm_local",
                  optimizerModel: senopatiModel,
                  targetModel: senopatiModel,
                  targetResponseId:
                    result.outcome === "answered"
                      ? (finalResponse?.responseId ?? null)
                      : null,
                  targetResponseHash:
                    result.outcome === "answered"
                      ? (finalResponse?.responseHash ?? null)
                      : null,
                  answerMode,
                  thinking:
                    result.outcome === "answered"
                      ? result.solver
                        ? result.solver.attempts.some(
                            (item) =>
                              item.name === "think" || item.mode === "think",
                          )
                        : result.policy.enableThinking
                      : false,
                  solver:
                    result.outcome === "answered" && result.solver
                      ? {
                          kind: result.solver.kind,
                          badge: result.solver.badge,
                          source: result.solver.source,
                          executed: result.solver.executed,
                          attempts: result.solver.attempts,
                        }
                      : null,
                  modelCalls: result.modelCalls,
                  optimizerCalls: pahamiCallCount,
                  codexTargetCalls: answerCallCount,
                },
                requestedModel: senopatiModel,
                responseModel:
                  finalResponse?.responseModel ?? run.requestedModel,
                responseId: finalResponse?.responseId ?? null,
              },
            });
          },
        );
      });
      if (!finalTransition.applied) {
        log("workspace_chat_completion_ignored", { runId });
        return;
      }
      log("workspace_chat_succeeded", {
        runId,
        outcome,
        agentVersion: "v4",
        route: result.spec.route,
        specSource: result.specSource,
        modelCalls: result.modelCalls,
      });
      return;
    }
    if (storedOptimization?.success) {
      retrievalCompleted = true;
      if (!codexRuntime) throw new Error("CODEX_SESSION_MISSING");
      if (!optimizerProvider || !optimizerModel || !campusOptimizerConnection) {
        throw new Error("OPTIMIZER_CONNECTION_MISSING");
      }
      const optimizerChat = optimizerChatProviderFromEnvironment(
        optimizerProvider,
        optimizerModel,
      );
      if (!optimizerChat) throw new Error("OPTIMIZER_CONNECTION_MISSING");
      const overallTimeout = AbortSignal.timeout(180_000);
      const optimizationSignal = AbortSignal.any([
        statusWatcher.signal,
        overallTimeout,
      ]);
      let optimizerCallCount = 0;
      let targetCallCount = 0;
      const lastTargetResponse: {
        current: {
          responseModel: string | null;
          responseId: string | null;
        } | null;
      } = { current: null };
      const appendOptimizationEvent = async (
        eventType:
          | "agent.action"
          | "tool.started"
          | "tool.completed"
          | "evaluation.result"
          | "usage.snapshot",
        payload: Record<string, unknown>,
      ) => {
        const inserted = await db.transaction(async (tx) => {
          const [lockedRun] = await tx
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .for("update");
          if (lockedRun?.status !== "running") return false;
          const [last] = await tx
            .select({ sequence: max(schema.runEvents.sequence) })
            .from(schema.runEvents)
            .where(
              and(
                eq(schema.runEvents.projectId, projectId),
                eq(schema.runEvents.runId, runId),
              ),
            );
          await tx.insert(schema.runEvents).values({
            projectId,
            runId,
            sequence: (last?.sequence ?? 0) + 1,
            eventType,
            attemptId: attempt.id,
            payload: { mode: "prompt_optimization", ...payload },
          });
          return true;
        });
        if (!inserted) {
          const [latest] = await db
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .limit(1);
          throw new RunNoLongerActiveError(latest?.status ?? null);
        }
      };
      const persistExecutionSnapshot = async (
        snapshot: OptimizationFrozenExecutionSnapshot,
      ) => {
        const frozen =
          OptimizationFrozenExecutionSnapshotSchema.parse(snapshot);
        const persisted = await db.transaction(async (tx) => {
          const [lockedRun] = await tx
            .select({
              status: schema.runs.status,
              configSnapshot: schema.runs.configSnapshot,
            })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .for("update");
          if (lockedRun?.status !== "running") return false;
          await tx
            .update(schema.runs)
            .set({
              configSnapshot: {
                ...(lockedRun.configSnapshot as Record<string, unknown>),
                optimizationExecutionSnapshot: frozen,
              },
            })
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
                eq(schema.runs.status, "running"),
              ),
            );
          return true;
        });
        if (!persisted) {
          const [latest] = await db
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .limit(1);
          throw new RunNoLongerActiveError(latest?.status ?? null);
        }
      };
      const history =
        frozenExecutionSnapshot?.history ??
        (await readPromptRunHistory({
          projectId,
          promptId: prompt.promptId,
          currentRunId: runId,
        }));
      const clarificationContext = readClarificationContext({
        projectId,
        runId,
        events: clarificationEvents,
      });
      const storedRetrievalSelection =
        run.configSnapshot.retrieval &&
        typeof run.configSnapshot.retrieval === "object" &&
        !Array.isArray(run.configSnapshot.retrieval)
          ? (run.configSnapshot.retrieval as Record<string, unknown>)
          : null;
      const hasFrozenGraphSelection = Boolean(
        storedRetrievalSelection &&
        Object.hasOwn(storedRetrievalSelection, "snapshotId"),
      );
      const graphSnapshotId = frozenExecutionSnapshot
        ? frozenExecutionSnapshot.graphSnapshotId
        : optimizationRetrievalStrategy !== "graph" ||
            optimizationSourceIds.length === 0
          ? null
          : hasFrozenGraphSelection
            ? (storedSelection.data.snapshotId ?? null)
            : ((await getActiveGraphSnapshot(db, projectId))?.snapshotId ??
              null);
      if (!frozenExecutionSnapshot) {
        await persistExecutionSnapshot({
          preflightComplete: false,
          preflightSummary: "",
          targetSelection: null,
          testCases: storedOptimization.data.testCases.map((testCase) => ({
            id: testCase.id,
            input: testCase.input,
            source: "user" as const,
            ...(testCase.verification
              ? { verification: testCase.verification }
              : {}),
          })),
          sourceIds: [...optimizationSourceIds],
          retrievalStrategy: optimizationRetrievalStrategy,
          graphSnapshotId,
          history: [...history],
        });
      }
      const sourceChunks = new Map<
        string,
        { sourceId: string; sourceName: string; text: string }
      >();
      const persistInvocation = async (input: {
        provider: OptimizerProviderId | "codex_app_server";
        purpose: "optimizer" | "target";
        response: OptimizationInvocation;
        metadata: Record<string, unknown>;
      }) => {
        const observedAt = new Date().toISOString();
        await storeOptimizationUsage({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: input.provider,
          purpose: input.purpose,
          responseId: input.response.responseId,
          usage: input.response.usage,
          observedAt,
        });
        await appendOptimizationEvent("usage.snapshot", {
          provider: input.provider,
          purpose: input.purpose,
          responseModel: input.response.responseModel,
          responseId: input.response.responseId,
          elapsedMs: input.response.elapsedMs,
          usage: input.response.usage,
          ...input.metadata,
        });
      };
      const invokeOptimizer = async (
        text: string,
        signal: AbortSignal,
        analysisInput?: Record<string, unknown>,
      ): Promise<OptimizationInvocation> => {
        if (optimizerCallCount >= 5)
          throw new Error("OPTIMIZATION_MODEL_CALL_BUDGET_EXCEEDED");
        assertRunActive(signal);
        const callNumber = optimizerCallCount + 1;
        const generatingCases =
          callNumber === 1 && storedOptimization.data.testCases.length === 0;
        await appendOptimizationEvent("agent.action", {
          phase: generatingCases
            ? "generate_cases"
            : optimizerProvider === "campus_gateway"
              ? "senopati_decision"
              : "optimizer_decision",
          summary: generatingCases
            ? "Optimizer menyiapkan contoh untuk mencoba prompt."
            : optimizerProvider === "campus_gateway"
              ? "Senopati menganalisis hasil dan menentukan langkah berikutnya."
              : "Optimizer menganalisis hasil dan menentukan langkah berikutnya.",
          provider: optimizerProvider,
          model: optimizerModel,
          modelCall: callNumber,
          analysisInput: analysisInput ?? {
            requestCharacters: text.length,
            requestFingerprint: sha256Text(text),
          },
        });
        const started = performance.now();
        const result = await withOptimizerInferenceReservation(
          optimizerProvider,
          () => {
            activeRemoteRequest = {
              provider: optimizerProvider,
              stage: generatingCases
                ? "optimizer_case_generation"
                : "optimizer_decision",
            };
            return optimizerChat.complete(
              {
                model: optimizerModel,
                purpose: "optimizer",
                maxOutputTokens: 2_048,
                messages: [
                  {
                    role: "system",
                    content:
                      "Kamu adalah optimizer prompt PromptLab. Ikuti format keluaran yang diminta. Ringkasan yang ditampilkan hanya satu kalimat publik; jangan keluarkan penalaran internal privat.",
                  },
                  { role: "user", content: text },
                ],
              },
              { signal },
            );
          },
        );
        activeRemoteRequest = null;
        optimizerCallCount += 1;
        const observedAt = result.observedAt;
        const usage = optimizationUsage(
          result.usage.inputTokens,
          result.usage.outputTokens,
          text,
          result.text,
          observedAt,
        );
        const invocation: OptimizationInvocation = {
          text: result.text,
          responseModel: result.responseModel,
          responseId: result.responseId,
          usage,
          elapsedMs: Math.round(performance.now() - started),
        };
        await persistInvocation({
          provider: optimizerProvider,
          purpose: "optimizer",
          response: invocation,
          metadata: { modelCall: optimizerCallCount },
        });
        assertRunActive(signal);
        return invocation;
      };
      const maxTargetCalls =
        (1 + storedOptimization.data.maxIterations) *
        Math.max(1, storedOptimization.data.testCases.length || 3);
      const invokeTarget = async (
        text: string,
        signal: AbortSignal,
        metadata?: {
          subject: "baseline" | "candidate";
          caseId: string;
          source: "user" | "generated";
          requestHash?: string;
          contextHash?: string;
        },
      ): Promise<OptimizationInvocation> => {
        if (targetCallCount >= maxTargetCalls)
          throw new Error("OPTIMIZATION_TARGET_CALL_BUDGET_EXCEEDED");
        assertRunActive(signal);
        const started = performance.now();
        await appendOptimizationEvent("agent.action", {
          phase: "target_test",
          summary:
            metadata?.subject === "baseline"
              ? "Mencoba prompt lama pada contoh yang sama."
              : "Mencoba prompt baru pada contoh yang sama.",
          provider: runTargetProvider,
          model: codexRuntime!.resolvedModel,
          ...(codexRuntime!.sentReasoningEffort
            ? { reasoningEffort: codexRuntime!.sentReasoningEffort }
            : {}),
          modelSelection: codexRuntime!.targetSelection.selection.model,
          effortSelection:
            codexRuntime!.targetSelection.selection.reasoningEffort,
          caseId: metadata?.caseId ?? null,
          source: metadata?.source ?? null,
          requestHash: metadata?.requestHash ?? null,
          contextHash: metadata?.contextHash ?? null,
        });
        const result = await executeTargetTurn({
          session: codexRuntime!.session,
          cliVersion: codexRuntime!.cliVersion,
          codexHomeFingerprint: codexRuntime!.codexHomeFingerprint,
          expectedAccountFingerprint: codexRuntime!.accountFingerprint,
          requestedModel: codexRuntime!.resolvedModel,
          ...(codexRuntime!.sentReasoningEffort
            ? { reasoningEffort: codexRuntime!.sentReasoningEffort }
            : {}),
          text,
          signal,
          beforeGeneration: async () => {
            assertRunActive(signal);
            await withTargetInferenceReservation(
              runTargetProvider,
              async () => {
                activeRemoteRequest = {
                  provider: runTargetProvider,
                  stage:
                    metadata?.subject === "baseline"
                      ? "codex_baseline_test"
                      : metadata?.subject === "candidate"
                        ? "codex_candidate_test"
                        : "codex_target_test",
                };
                targetCallCount += 1;
              },
            );
          },
        });
        activeRemoteRequest = null;
        const observedAt = new Date().toISOString();
        const codexUsage = codexUsageSnapshot(
          result.usage,
          result.turnId,
          observedAt,
        );
        const usage = optimizationUsage(
          codexUsage.inputTokens,
          codexUsage.outputTokens,
          text,
          result.text,
          observedAt,
        );
        const invocation: OptimizationInvocation = {
          text: result.text,
          responseModel: result.responseModel,
          responseId: result.turnId,
          usage,
          elapsedMs: Math.round(performance.now() - started),
        };
        lastTargetResponse.current = {
          responseModel: result.responseModel,
          responseId: result.turnId,
        };
        await persistInvocation({
          provider: runTargetProvider,
          purpose: "target",
          response: invocation,
          metadata: {
            modelCall: targetCallCount,
            subject: metadata?.subject ?? null,
            caseId: metadata?.caseId ?? null,
            source: metadata?.source ?? null,
            requestHash: metadata?.requestHash ?? null,
            contextHash: metadata?.contextHash ?? null,
          },
        });
        assertRunActive(signal);
        return invocation;
      };

      if (frozenExecutionSnapshot?.targetSelection) {
        await appendOptimizationEvent("agent.action", {
          phase: "target_selection_revalidated",
          summary: `Model dan effort target yang sudah dibekukan divalidasi ulang terhadap katalog ${targetLabel(runTargetProvider)} saat ini.`,
          targetSelection: codexRuntime.targetSelection,
        });
      }
      const targetSelectionRequest = storedOptimization.data
        .targetSelection ?? {
        model: "selected" as const,
        reasoningEffort: "selected" as const,
      };
      const targetRequestedReasoningEffort =
        targetSelectionRequest.reasoningEffort === "auto"
          ? undefined
          : typeof run.configSnapshot.reasoningEffort === "string"
            ? run.configSnapshot.reasoningEffort
            : undefined;
      const result = await optimizePromptAutomatically({
        projectId,
        originalPrompt: prompt.text,
        invariants: prompt.invariants,
        request: storedOptimization.data,
        optimizerModel,
        targetSelection: codexRuntime.targetSelection,
        targetSelectionRequest,
        targetRequestedModel: run.requestedModel,
        ...(targetRequestedReasoningEffort !== undefined
          ? { targetRequestedReasoningEffort }
          : {}),
        targetCapabilities: codexRuntime.models,
        resolveTargetSelection: async (recommendation) => {
          let resolved: ReturnType<typeof resolveOptimizationTargetSelection>;
          try {
            resolved = resolveOptimizationTargetSelection({
              models: codexRuntime!.models,
              requestedModel: run.requestedModel,
              ...(targetRequestedReasoningEffort !== undefined
                ? { requestedReasoningEffort: targetRequestedReasoningEffort }
                : {}),
              selection: targetSelectionRequest,
              recommendation,
              observedAt: new Date().toISOString(),
            });
          } catch (error) {
            if (!(error instanceof OptimizationTargetSelectionError)) {
              throw error;
            }
            throw new CodexProviderError(
              error.code,
              error.code === "codex_model_unavailable"
                ? "No compatible text model is available in the current Codex model catalog."
                : "No compatible reasoning effort is available in the current Codex model catalog.",
            );
          }
          codexRuntime = {
            ...codexRuntime!,
            resolvedModel: resolved.model.id,
            sentReasoningEffort: resolved.sentReasoningEffort,
            targetSelection: resolved.evidence,
          };
          const modelAttemptUpdated = await db.transaction(async (tx) => {
            const [lockedRun] = await tx
              .select({ status: schema.runs.status })
              .from(schema.runs)
              .where(
                and(
                  eq(schema.runs.projectId, projectId),
                  eq(schema.runs.id, runId),
                ),
              )
              .for("update");
            if (lockedRun?.status !== "running") return false;
            await tx
              .update(schema.modelAttempts)
              .set({ requestedModel: resolved.model.id })
              .where(
                and(
                  eq(schema.modelAttempts.projectId, projectId),
                  eq(schema.modelAttempts.id, attempt.id),
                ),
              );
            return true;
          });
          if (!modelAttemptUpdated) {
            const [latest] = await db
              .select({ status: schema.runs.status })
              .from(schema.runs)
              .where(
                and(
                  eq(schema.runs.projectId, projectId),
                  eq(schema.runs.id, runId),
                ),
              )
              .limit(1);
            throw new RunNoLongerActiveError(latest?.status ?? null);
          }
          return resolved.evidence;
        },
        ...(frozenExecutionSnapshot ? { frozenExecutionSnapshot } : {}),
        graphSnapshotId,
        retrievalStrategy: optimizationRetrievalStrategy,
        persistExecutionSnapshot,
        evaluationContext: {
          runId,
          attemptId: attempt.id,
          targetProvider: runTargetProvider,
          targetRequestedModel: run.requestedModel,
          targetRequestedEffort: targetRequestedReasoningEffort ?? null,
          targetProviderVersion: codexRuntime!.cliVersion,
          optimizerConfig: {
            provider: optimizerProvider,
            model: optimizerModel,
            connectionId: campusOptimizerConnection?.id ?? null,
            request: storedOptimization.data,
          },
          runConfig: run.configSnapshot,
          targetConfig: {
            requestedModel: run.requestedModel,
            requestedEffort: targetRequestedReasoningEffort ?? null,
            resolvedModel: codexRuntime!.resolvedModel,
            sentEffort: codexRuntime!.sentReasoningEffort ?? null,
            targetSelection: codexRuntime!.targetSelection,
          },
          retrievalConfig: {
            strategy: optimizationRetrievalStrategy,
            sourceIds: optimizationSourceIds,
            snapshotId: graphSnapshotId,
            contextBudgetTokens:
              GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
          },
          workspaceSnapshot: {
            mode: "none",
            snapshotId: null,
            contentHash: null,
          },
          policyVersion: "promptlab.r3.evidence.v1",
          contextBudgetTokens:
            GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
        },
        resolveEvaluationEvidence: async (testCases, retrieval, signal) =>
          resolveOptimizationEvaluationEvidence({
            testCases,
            sourceIds: [...retrieval.sourceIds],
            retrievalStrategy: retrieval.retrievalStrategy,
            graphSnapshotId: retrieval.graphSnapshotId,
            contextBudgetTokens:
              GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
            signal,
            captureSourceManifest: async (selectedSourceIds) => {
              if (
                new Set(selectedSourceIds).size !== selectedSourceIds.length
              ) {
                throw new Error("EVALUATION_SOURCE_SELECTION_CHANGED");
              }
              if (selectedSourceIds.length === 0) return [];
              const versions = await db
                .select({
                  documentId: schema.documents.id,
                  documentVersionId: schema.documentVersions.id,
                  documentVersion: schema.documentVersions.version,
                  checksum: schema.documentVersions.checksum,
                })
                .from(schema.documents)
                .innerJoin(
                  schema.documentVersions,
                  and(
                    eq(
                      schema.documents.projectId,
                      schema.documentVersions.projectId,
                    ),
                    eq(schema.documents.id, schema.documentVersions.documentId),
                    eq(
                      schema.documents.activeVersionId,
                      schema.documentVersions.id,
                    ),
                  ),
                )
                .where(
                  and(
                    eq(schema.documents.projectId, projectId),
                    inArray(schema.documents.id, [...selectedSourceIds]),
                    isNull(schema.documents.deletedAt),
                    eq(schema.documentVersions.eligible, true),
                  ),
                );
              if (versions.length !== selectedSourceIds.length) {
                throw new Error("EVALUATION_SOURCE_SELECTION_CHANGED");
              }
              return versions;
            },
            retrieve: ({ query, sourceIds, strategy, snapshotId, signal }) => {
              if (signal.aborted) {
                throw signal.reason ?? new Error("Optimization canceled");
              }
              return retrieveKnowledgeContext(db, {
                projectId,
                query,
                strategy,
                sourceIds: [...sourceIds],
                snapshotId,
                bounds: {
                  maxEstimatedContextTokens:
                    GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
                },
                runId,
              });
            },
          }),
        graphToolHandlers: createOptimizationGraphToolHandlers({
          db,
          sourceIds: optimizationSourceIds,
          graphSnapshotId,
          runId,
        }),
        sourceIds: optimizationSourceIds,
        history,
        clarificationContext,
        signal: optimizationSignal,
        invokeOptimizer,
        invokeTarget,
        searchKnowledge: async ({ query, sourceIds, snapshotId, signal }) => {
          assertRunActive(signal);
          const retrieval = await retrieveKnowledgeContext(db, {
            projectId,
            query,
            strategy: optimizationRetrievalStrategy,
            sourceIds: [...sourceIds],
            snapshotId,
            runId,
          });
          for (const evidence of retrieval.evidence) {
            sourceChunks.set(evidence.chunkId, {
              sourceId: evidence.documentId,
              sourceName: evidence.documentName,
              text: evidence.chunkContent,
            });
          }
          return {
            context: retrieval.packedContext,
            chunkIds: retrieval.evidence.map((evidence) => evidence.chunkId),
            resultCount: retrieval.evidence.length,
          };
        },
        readSource: async (chunkId, signal) => {
          assertRunActive(signal);
          const source = sourceChunks.get(chunkId);
          return source
            ? {
                sourceId: source.sourceId,
                sourceName: source.sourceName,
                chunkId,
                text: source.text,
                characterCount: source.text.length,
              }
            : { available: false };
        },
        persistDraft: (candidate) =>
          persistPromptOptimizationDraft({
            projectId,
            runId,
            promptId: prompt.promptId,
            parentVersionId: run.promptVersionId!,
            text: candidate.text,
            invariants: prompt.invariants,
          }),
        onPhase: async (phase, summary, details = {}) => {
          await appendOptimizationEvent("agent.action", {
            phase,
            summary,
            ...details,
          });
        },
        onAgentEvent: async (event) => {
          if (event.type === "agent.action") {
            await appendOptimizationEvent("agent.action", {
              phase: event.clarificationRequired
                ? "clarification_required"
                : "decision",
              provider: optimizerProvider,
              model: optimizerModel,
              turn: event.turn,
              selectedTools: event.selectedTools ?? [],
              decisionOutcome: event.decisionOutcome,
              summary: event.summary,
            });
          } else if (event.type === "tool.started") {
            await appendOptimizationEvent("tool.started", {
              turn: event.turn,
              toolName: event.toolName,
              ...(event.toolName === "call_codex_target"
                ? {
                    provider: runTargetProvider,
                    purpose: "target",
                    model: codexRuntime?.resolvedModel ?? run.requestedModel,
                  }
                : {}),
              ...(event.toolName === "search_knowledge"
                ? { retrievalStrategy: optimizationRetrievalStrategy }
                : {}),
              argumentsSummary: event.argumentsSummary ?? {},
              summary: event.summary,
            });
          } else if (event.type === "tool.completed") {
            await appendOptimizationEvent("tool.completed", {
              turn: event.turn,
              toolName: event.toolName,
              ...(event.toolName === "call_codex_target"
                ? {
                    provider: runTargetProvider,
                    purpose: "target",
                    model: codexRuntime?.resolvedModel ?? run.requestedModel,
                  }
                : {}),
              ...(event.toolName === "search_knowledge"
                ? { retrievalStrategy: optimizationRetrievalStrategy }
                : {}),
              resultSummary: event.resultSummary ?? {},
              summary: event.summary,
            });
          } else {
            await appendOptimizationEvent("agent.action", {
              phase: event.type,
              turn: event.turn,
              summary: event.summary,
            });
          }
        },
        onEvaluation: async (
          subject,
          subjectId,
          caseResults,
          metrics,
          invariantStatus,
          evidenceManifest,
        ) => {
          await appendOptimizationEvent("evaluation.result", {
            subject,
            subjectId,
            invariantStatus,
            ...(evidenceManifest ? { evidenceManifest } : {}),
            caseResults: caseResults.map((result) => ({
              ...result,
              caseId: result.id,
              text: result.answer,
            })),
            metrics,
          });
        },
      });
      assertRunActive(optimizationSignal);
      if (result.status === "clarification_required") {
        if (!result.clarification) {
          throw new Error("OPTIMIZER_CLARIFICATION_PAYLOAD_MISSING");
        }
        const parked = await persistOptimizationClarification({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: optimizerProvider,
          promptId: prompt.promptId,
          promptVersionId: run.promptVersionId!,
          clarification: result.clarification,
          metrics: {
            optimizationOverheadMs: result.optimizationOverheadMs,
            optimizerElapsedMs: result.optimizer.elapsedMs,
            optimizerOverheadMs: result.optimizer.overheadMs,
            optimizerCalls: result.optimizer.calls,
            decisionTurnCount: result.decisionTurnCount,
            toolCallCount: result.toolCallCount,
            targetCallCount,
            targetSelection: result.targetSelection,
          },
        });
        if (parked.applied) {
          log("run_parked_for_clarification", {
            runId,
            clarificationId: parked.clarificationId,
          });
        } else {
          log("run_clarification_ignored", { runId });
        }
        return;
      }
      const last = lastTargetResponse.current;
      const finalTransition = await db.transaction(async (tx) => {
        const [lockedRun] = await tx
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.id, runId),
            ),
          )
          .for("update");
        return transitionWhileRunIsActive(
          lockedRun?.status ?? null,
          async () => {
            await tx
              .update(schema.modelAttempts)
              .set({
                status: "succeeded",
                ...(last
                  ? {
                      responseModel: last.responseModel,
                      providerResponseId: last.responseId,
                    }
                  : {}),
                remoteOutcomeKnown: true,
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.modelAttempts.projectId, projectId),
                  eq(schema.modelAttempts.id, attempt.id),
                ),
              );
            await tx
              .update(schema.runs)
              .set({
                status: "succeeded",
                ...(last ? { responseModel: last.responseModel } : {}),
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.runs.projectId, projectId),
                  eq(schema.runs.id, runId),
                  eq(schema.runs.status, "running"),
                ),
              );
            const [lastEvent] = await tx
              .select({ sequence: max(schema.runEvents.sequence) })
              .from(schema.runEvents)
              .where(
                and(
                  eq(schema.runEvents.projectId, projectId),
                  eq(schema.runEvents.runId, runId),
                ),
              );
            await tx.insert(schema.runEvents).values({
              projectId,
              runId,
              sequence: (lastEvent?.sequence ?? 0) + 1,
              eventType: "run.completed",
              attemptId: attempt.id,
              payload: {
                status: "succeeded",
                mode: "prompt_optimization",
                text: result.candidate?.prompt ?? prompt.text,
                result,
                optimizerProvider,
                optimizerModel,
                optimizerCalls: optimizerCallCount,
                requestedModel: run.requestedModel,
                resolvedModel: codexRuntime!.resolvedModel,
                reasoningEffort: codexRuntime!.sentReasoningEffort ?? null,
                targetSelection: result.targetSelection,
                responseModel: last?.responseModel ?? run.requestedModel,
                responseId: last?.responseId ?? null,
              },
            });
          },
        );
      });
      if (!finalTransition.applied) {
        log("run_completion_ignored", { runId });
        return;
      }
      log("prompt_optimization_succeeded", {
        runId,
        outcome: result.status,
        optimizerCalls: optimizerCallCount,
        targetCalls: targetCallCount,
        toolCalls: result.toolCallCount,
      });
      return;
    }
    if (storedControlledEvaluation?.success) {
      if (!codexRuntime || !controlledCandidatePrompt) {
        throw new Error("CONTROLLED_EVALUATION_TARGET_MISSING");
      }
      const controlledSignal = AbortSignal.any([
        statusWatcher.signal,
        AbortSignal.timeout(180_000),
      ]);
      const appendControlledEvent = async (
        eventType: "agent.action" | "usage.snapshot",
        payload: Record<string, unknown>,
      ) => {
        const inserted = await db.transaction(async (tx) => {
          const [lockedRun] = await tx
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .for("update");
          if (lockedRun?.status !== "running") return false;
          const [last] = await tx
            .select({ sequence: max(schema.runEvents.sequence) })
            .from(schema.runEvents)
            .where(
              and(
                eq(schema.runEvents.projectId, projectId),
                eq(schema.runEvents.runId, runId),
              ),
            );
          await tx.insert(schema.runEvents).values({
            projectId,
            runId,
            sequence: (last?.sequence ?? 0) + 1,
            eventType,
            attemptId: attempt.id,
            payload: { mode: "controlled_evaluation", ...payload },
          });
          return true;
        });
        if (!inserted) {
          const [latest] = await db
            .select({ status: schema.runs.status })
            .from(schema.runs)
            .where(
              and(
                eq(schema.runs.projectId, projectId),
                eq(schema.runs.id, runId),
              ),
            )
            .limit(1);
          throw new RunNoLongerActiveError(latest?.status ?? null);
        }
      };
      let targetCallCount = 0;
      let lastControlledResponse: {
        responseModel: string;
        responseId: string | null;
      } | null = null;
      const result = await executeControlledEvaluationBatch({
        projectId,
        runId,
        attemptId: attempt.id,
        request: storedControlledEvaluation.data,
        baselinePrompt: prompt.text,
        candidatePrompt: controlledCandidatePrompt,
        contextBudgetTokens:
          GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
        signal: controlledSignal,
        onEvidenceResolved: () => {
          retrievalCompleted = true;
        },
        captureSourceManifest: async (selectedSourceIds) => {
          if (new Set(selectedSourceIds).size !== selectedSourceIds.length) {
            throw new Error("CONTROLLED_EVALUATION_SOURCE_SELECTION_CHANGED");
          }
          if (selectedSourceIds.length === 0) return [];
          const versions = await db
            .select({
              documentId: schema.documents.id,
              documentVersionId: schema.documentVersions.id,
              documentVersion: schema.documentVersions.version,
              checksum: schema.documentVersions.checksum,
            })
            .from(schema.documents)
            .innerJoin(
              schema.documentVersions,
              and(
                eq(
                  schema.documents.projectId,
                  schema.documentVersions.projectId,
                ),
                eq(schema.documents.id, schema.documentVersions.documentId),
                eq(
                  schema.documents.activeVersionId,
                  schema.documentVersions.id,
                ),
              ),
            )
            .where(
              and(
                eq(schema.documents.projectId, projectId),
                inArray(schema.documents.id, [...selectedSourceIds]),
                isNull(schema.documents.deletedAt),
                eq(schema.documentVersions.eligible, true),
              ),
            );
          if (versions.length !== selectedSourceIds.length) {
            throw new Error("CONTROLLED_EVALUATION_SOURCE_SELECTION_CHANGED");
          }
          return versions;
        },
        retrieve: ({ query, sourceIds, strategy, snapshotId, signal }) => {
          assertRunActive(signal);
          return retrieveKnowledgeContext(db, {
            projectId,
            query,
            strategy,
            sourceIds: [...sourceIds],
            snapshotId,
            runId,
          });
        },
        onTrace: async (trace) =>
          appendControlledEvent("agent.action", {
            phase: trace.phase,
            arm: trace.arm,
            caseId: trace.caseId,
            split: trace.split,
            subject: trace.subject,
            promptHash: trace.promptHash,
            requestHash: trace.requestHash,
            contextHash: trace.contextHash,
            pairConfigHash: trace.pairConfigHash,
            ...(trace.status ? { responseStatus: trace.status } : {}),
          }),
        invoke: async (call) => {
          assertRunActive(call.signal);
          const started = performance.now();
          let response;
          try {
            response = await executeTargetTurn({
              session: codexRuntime!.session,
              cliVersion: codexRuntime!.cliVersion,
              codexHomeFingerprint: codexRuntime!.codexHomeFingerprint,
              expectedAccountFingerprint: codexRuntime!.accountFingerprint,
              requestedModel: codexRuntime!.resolvedModel,
              ...(codexRuntime!.sentReasoningEffort
                ? { reasoningEffort: codexRuntime!.sentReasoningEffort }
                : {}),
              text: call.text,
              signal: call.signal,
              beforeGeneration: async () => {
                assertRunActive(call.signal);
                if (
                  process.env.PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN?.trim()
                ) {
                  await reserveTargetInferenceCall(runTargetProvider);
                }
                activeRemoteRequest = {
                  provider: runTargetProvider,
                  stage: `controlled_${call.arm}_${call.subject}`,
                };
                targetCallCount += 1;
              },
            });
          } catch (error) {
            if (
              error instanceof CodexProviderError &&
              !error.outcomeMayBeUnknown
            ) {
              activeRemoteRequest = null;
              return { status: "failed" as const, errorCode: error.code };
            }
            if (activeRemoteRequest && error instanceof Error) {
              Object.assign(error, { outcomeMayBeUnknown: true });
            }
            throw error;
          }
          activeRemoteRequest = null;
          const observedAt = new Date().toISOString();
          const usage = codexUsageSnapshot(
            response.usage,
            response.turnId,
            observedAt,
          );
          try {
            await storeControlledEvaluationUsage({
              provider: runTargetProvider,
              projectId,
              runId,
              attemptId: attempt.id,
              responseId: response.turnId,
              usage,
              observedAt,
            });
            await appendControlledEvent("usage.snapshot", {
              provider: runTargetProvider,
              purpose: "target",
              arm: call.arm,
              caseId: call.caseId,
              split: call.split,
              subject: call.subject,
              promptHash: call.promptHash,
              requestHash: call.requestHash,
              contextHash: call.contextHash,
              responseModel: response.responseModel,
              responseId: response.turnId,
              elapsedMs: Math.round(performance.now() - started),
              usage,
            });
          } catch {
            throw new ControlledEvaluationFatalError(
              "CONTROLLED_EVALUATION_USAGE_PERSIST_FAILED",
            );
          }
          lastControlledResponse = {
            responseModel: response.responseModel,
            responseId: response.turnId,
          };
          assertRunActive(call.signal);
          return {
            status: "succeeded" as const,
            text: response.text,
            responseId: response.turnId,
            responseModel: response.responseModel,
            usage,
            latencyMs: Math.round(performance.now() - started),
          };
        },
      });
      assertRunActive(controlledSignal);
      const completionTransition = await db.transaction(async (tx) => {
        const [lockedRun] = await tx
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.id, runId),
            ),
          )
          .for("update");
        return transitionWhileRunIsActive(
          lockedRun?.status ?? null,
          async () => {
            await tx
              .update(schema.modelAttempts)
              .set({
                status: "succeeded",
                ...(lastControlledResponse
                  ? {
                      responseModel: lastControlledResponse.responseModel,
                      providerResponseId: lastControlledResponse.responseId,
                    }
                  : {}),
                remoteOutcomeKnown: true,
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.modelAttempts.projectId, projectId),
                  eq(schema.modelAttempts.id, attempt.id),
                ),
              );
            await tx
              .update(schema.runs)
              .set({
                status: "succeeded",
                ...(lastControlledResponse
                  ? { responseModel: lastControlledResponse.responseModel }
                  : {}),
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.runs.projectId, projectId),
                  eq(schema.runs.id, runId),
                  eq(schema.runs.status, "running"),
                ),
              );
            const [last] = await tx
              .select({ sequence: max(schema.runEvents.sequence) })
              .from(schema.runEvents)
              .where(
                and(
                  eq(schema.runEvents.projectId, projectId),
                  eq(schema.runEvents.runId, runId),
                ),
              );
            await tx.insert(schema.runEvents).values({
              projectId,
              runId,
              sequence: (last?.sequence ?? 0) + 1,
              eventType: "run.completed",
              attemptId: attempt.id,
              payload: {
                status: "succeeded",
                mode: "controlled_evaluation",
                controlledEvaluation: result,
                requestedModel: run.requestedModel,
                resolvedModel: codexRuntime!.resolvedModel,
                reasoningEffort: codexRuntime!.sentReasoningEffort ?? null,
                responseModel:
                  lastControlledResponse?.responseModel ??
                  codexRuntime!.resolvedModel,
                responseId: lastControlledResponse?.responseId ?? null,
              },
            });
          },
        );
      });
      if (!completionTransition.applied) {
        log("run_completion_ignored", { runId });
        return;
      }
      log("controlled_evaluation_succeeded", {
        runId,
        outcome: result.status,
        expectedTargetCalls: result.expectedRequestCount,
        attemptedTargetCalls: targetCallCount,
      });
      return;
    }
    if (!workspaceFileDraftRequested) {
      await failQueuedRun(
        projectId,
        runId,
        "RUN_INTENT_DISPATCH_UNSUPPORTED",
        "This run intent has no user-facing target dispatch; no provider request was sent.",
      );
      return;
    }
    const originalFileDraft = verifiedFileDraftPrompt;
    if (!originalFileDraft) {
      throw new Error("WORKSPACE_FILE_DRAFT_PROMPT_INVALID");
    }
    if (!optimizerModel || !campusOptimizerConnection || !codexRuntime) {
      throw new Error("WORKSPACE_FILE_DRAFT_OPTIMIZER_UNAVAILABLE");
    }
    retrievalCompleted = true;
    const taskOptimizationInput = createFileDraftTaskOptimizationInput(
      originalFileDraft.task,
    );
    const taskOptimizationSignal = AbortSignal.any([
      statusWatcher.signal,
      AbortSignal.timeout(180_000),
    ]);
    const taskOptimizer = new CampusChatProvider({
      apiKey: process.env.PROMPTLAB_CAMPUS_API_KEY!.trim(),
      timeoutMs: campusOptimizerTimeoutMsFromEnvironment(process.env),
      // Thinking models (qwen3.5) otherwise spend the output budget on reasoning.
      disableThinking: true,
    });
    let taskOptimizerCallCount = 0;
    let taskTargetCallCount = 0;
    const taskOptimization = await optimizePromptAutomatically({
      projectId,
      ...taskOptimizationInput,
      optimizerModel,
      ...(codexRuntime.targetSelection
        ? { targetSelection: codexRuntime.targetSelection }
        : {}),
      ...(taskOptimizationInput.request.targetSelection
        ? {
            targetSelectionRequest:
              taskOptimizationInput.request.targetSelection,
          }
        : {}),
      targetRequestedModel: run.requestedModel,
      ...(typeof run.configSnapshot.reasoningEffort === "string"
        ? {
            targetRequestedReasoningEffort: run.configSnapshot.reasoningEffort,
          }
        : {}),
      targetCapabilities: codexRuntime.models,
      signal: taskOptimizationSignal,
      invokeOptimizer: async (
        text,
        signal,
      ): Promise<OptimizationInvocation> => {
        if (taskOptimizerCallCount >= 5) {
          throw new Error("OPTIMIZATION_MODEL_CALL_BUDGET_EXCEEDED");
        }
        assertRunActive(signal);
        activeRemoteRequest = {
          provider: "campus_gateway",
          stage: "file_draft_task_optimization",
        };
        const started = performance.now();
        const result = await taskOptimizer.complete(
          {
            model: optimizerModel,
            purpose: "optimizer",
            maxOutputTokens: 2_048,
            messages: [
              {
                role: "system",
                content:
                  "Kamu adalah Senopati, agen pengarah perbaikan prompt. Ikuti format keluaran yang diminta. Ringkasan yang ditampilkan hanya satu kalimat publik; jangan keluarkan penalaran internal privat.",
              },
              { role: "user", content: text },
            ],
          },
          { signal },
        );
        activeRemoteRequest = null;
        taskOptimizerCallCount += 1;
        const usage = optimizationUsage(
          result.usage.inputTokens,
          result.usage.outputTokens,
          text,
          result.text,
          result.observedAt,
        );
        const invocation: OptimizationInvocation = {
          text: result.text,
          responseModel: result.responseModel,
          responseId: result.responseId,
          usage,
          elapsedMs: Math.round(performance.now() - started),
        };
        await storeOptimizationUsage({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: "campus_gateway",
          purpose: "optimizer",
          responseId: invocation.responseId,
          usage: invocation.usage,
          observedAt: result.observedAt,
        });
        assertRunActive(signal);
        return invocation;
      },
      invokeTarget: async (
        text,
        signal,
        metadata,
      ): Promise<OptimizationInvocation> => {
        if (taskTargetCallCount >= 6) {
          throw new Error("OPTIMIZATION_TARGET_CALL_BUDGET_EXCEEDED");
        }
        assertRunActive(signal);
        const started = performance.now();
        const result = await executeTargetTurn({
          session: codexRuntime!.session,
          cliVersion: codexRuntime!.cliVersion,
          codexHomeFingerprint: codexRuntime!.codexHomeFingerprint,
          expectedAccountFingerprint: codexRuntime!.accountFingerprint,
          requestedModel: codexRuntime!.resolvedModel,
          ...(codexRuntime!.sentReasoningEffort
            ? { reasoningEffort: codexRuntime!.sentReasoningEffort }
            : {}),
          text,
          signal,
          beforeGeneration: async () => {
            assertRunActive(signal);
            if (process.env.PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN?.trim()) {
              await reserveTargetInferenceCall(runTargetProvider);
            }
            activeRemoteRequest = {
              provider: runTargetProvider,
              stage:
                metadata?.subject === "baseline"
                  ? "codex_baseline_test"
                  : "codex_candidate_test",
            };
            taskTargetCallCount += 1;
          },
        });
        activeRemoteRequest = null;
        const observedAt = new Date().toISOString();
        const codexUsage = codexUsageSnapshot(
          result.usage,
          result.turnId,
          observedAt,
        );
        const usage = optimizationUsage(
          codexUsage.inputTokens,
          codexUsage.outputTokens,
          text,
          result.text,
          observedAt,
        );
        const invocation: OptimizationInvocation = {
          text: result.text,
          responseModel: result.responseModel,
          responseId: result.turnId,
          usage,
          elapsedMs: Math.round(performance.now() - started),
        };
        await storeOptimizationUsage({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: runTargetProvider,
          purpose: "target",
          responseId: invocation.responseId,
          usage: invocation.usage,
          observedAt,
        });
        assertRunActive(signal);
        return invocation;
      },
    });
    assertRunActive(taskOptimizationSignal);
    const selectedTask = selectFileDraftTaskOptimization({
      originalTask: originalFileDraft.task,
      status: taskOptimization.status,
      candidate: taskOptimization.candidate,
    });
    const optimizedCodexPrompt = composeWorkspaceFileDraftPrompt({
      task: selectedTask.task,
      fileText: originalFileDraft.fileText,
    });
    const optimizedFileDraftCheck = parseFileDraftPromptForOptimization(
      optimizedCodexPrompt,
      storedWorkspaceFileDraft?.success
        ? storedWorkspaceFileDraft.data.snapshotHash
        : "",
    );
    if (
      !optimizedFileDraftCheck ||
      optimizedFileDraftCheck.task !== selectedTask.task ||
      optimizedFileDraftCheck.fileText !== originalFileDraft.fileText
    ) {
      throw new Error("WORKSPACE_FILE_DRAFT_OPTIMIZATION_INVALID");
    }
    const fileDraftOptimizationEvidence =
      createFileDraftTaskOptimizationEvidence({
        originalTask: originalFileDraft.task,
        optimizedTask: selectedTask.task,
        outcome: selectedTask.outcome,
        optimizerStatus: taskOptimization.status,
      });
    assertRunActive(statusWatcher.signal);
    const completion = await (async () => {
      const userText = optimizedCodexPrompt;
      if (TargetProviderIdSchema.safeParse(run.provider).success) {
        if (!codexRuntime) throw new Error("CODEX_SESSION_MISSING");
        const result = await executeTargetTurn({
          session: codexRuntime.session,
          cliVersion: codexRuntime.cliVersion,
          codexHomeFingerprint: codexRuntime.codexHomeFingerprint,
          expectedAccountFingerprint: codexRuntime.accountFingerprint,
          requestedModel: run.requestedModel,
          ...(typeof run.configSnapshot.reasoningEffort === "string"
            ? { reasoningEffort: run.configSnapshot.reasoningEffort }
            : {}),
          text: userText,
          signal: statusWatcher.signal,
          beforeGeneration: async () => {
            if (process.env.PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN?.trim()) {
              await reserveTargetInferenceCall(runTargetProvider);
            }
            activeRemoteRequest = {
              provider: runTargetProvider,
              stage: "workspace_file_draft_generation",
            };
          },
        });
        activeRemoteRequest = null;
        const observedAt = new Date().toISOString();
        return {
          text: result.text,
          requestedModel: run.requestedModel,
          responseModel: result.responseModel,
          responseId: result.turnId,
          usage: codexUsageSnapshot(result.usage, result.turnId, observedAt),
          observedAt,
        };
      }
      throw new Error("WORKSPACE_FILE_DRAFT_TARGET_INVALID");
    })();
    const completionTransition = await db.transaction(async (tx) => {
      const [lockedRun] = await tx
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(
          and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
        )
        .for("update");
      return transitionWhileRunIsActive(lockedRun?.status ?? null, async () => {
        await tx
          .update(schema.modelAttempts)
          .set({
            status: "succeeded",
            responseModel: completion.responseModel,
            providerResponseId: completion.responseId,
            remoteOutcomeKnown: true,
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.modelAttempts.projectId, projectId),
              eq(schema.modelAttempts.id, attempt.id),
            ),
          );
        await tx
          .update(schema.runs)
          .set({
            status: "succeeded",
            responseModel: completion.responseModel,
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.id, runId),
              eq(schema.runs.status, "running"),
            ),
          );
        const tokenValue = (metric: typeof completion.usage.inputTokens) =>
          metric.status === "unknown" ? null : metric.value;
        await tx.insert(schema.usageRecords).values({
          projectId,
          runId,
          attemptId: attempt.id,
          provider: run.provider,
          purpose: run.purpose,
          providerResponseId: completion.responseId,
          inputTokens: tokenValue(completion.usage.inputTokens),
          outputTokens: tokenValue(completion.usage.outputTokens),
          cacheReadTokens: tokenValue(completion.usage.cacheReadTokens),
          cacheWriteTokens: tokenValue(completion.usage.cacheWriteTokens),
          provenance: aggregateUsageProvenance(completion.usage),
          completeness: completion.usage.completeness,
          mapperVersion: completion.usage.mapperVersion,
          sanitizedRawUsage: completion.usage,
          observedAt: new Date(completion.observedAt),
        });
        const [last] = await tx
          .select({ sequence: max(schema.runEvents.sequence) })
          .from(schema.runEvents)
          .where(
            and(
              eq(schema.runEvents.projectId, projectId),
              eq(schema.runEvents.runId, runId),
            ),
          );
        await tx.insert(schema.runEvents).values([
          {
            projectId,
            runId,
            sequence: (last?.sequence ?? 0) + 1,
            eventType: "usage.snapshot",
            attemptId: attempt.id,
            payload: completion.usage,
          },
          {
            projectId,
            runId,
            sequence: (last?.sequence ?? 0) + 2,
            eventType: "run.completed",
            attemptId: attempt.id,
            payload: {
              status: "succeeded",
              mode: "workspace_file_draft",
              text: completion.text,
              requestedModel: completion.requestedModel,
              responseModel: completion.responseModel,
              responseId: completion.responseId,
              workspaceFileDraft: {
                ...fileDraftOptimizationEvidence,
                optimizerModel,
                snapshotHash: storedWorkspaceFileDraft?.success
                  ? storedWorkspaceFileDraft.data.snapshotHash
                  : null,
                optimizedPromptHash: sha256Text(optimizedCodexPrompt),
              },
            },
          },
        ]);
      });
    });
    if (!completionTransition.applied) {
      log("run_completion_ignored", { runId });
      return;
    }
    log("run_succeeded", {
      runId,
      responseModel: completion.responseModel,
      usage: completion.usage.completeness,
    });
  } catch (error) {
    if (
      error instanceof RunNoLongerActiveError ||
      statusWatcher.signal.reason instanceof RunNoLongerActiveError
    ) {
      log("run_no_longer_active", {
        runId,
        persistedStatus: statusWatcher.signal.reason.persistedStatus,
      });
      return;
    }
    const failedRemoteRequest = activeRemoteRequest as {
      provider: OptimizerProviderId | "codex_app_server";
      stage: string;
    } | null;
    const optimizationFailure =
      storedOptimization?.success || workspaceFileDraftRequested
        ? promptOptimizationFailureDetails(
            error,
            false,
            optimizerProvider ?? "campus_gateway",
            run.provider,
          )
        : null;
    const controlledEvaluationErrorCode =
      storedControlledEvaluation?.success &&
      error instanceof Error &&
      /^(?:CONTROLLED_EVALUATION|EVALUATION)_[A-Z0-9_]{1,110}$/u.test(
        error.message,
      )
        ? error.message
        : null;
    const code =
      error instanceof RunStatusWatchError
        ? "RUN_STATUS_WATCH_FAILED"
        : error instanceof ControlledEvaluationInterruptedError
          ? error.code
          : error instanceof ControlledEvaluationFatalError
            ? error.code
            : workspaceChatRequested
              ? error instanceof ApiModelProviderError
                ? `API_MODEL_${error.code}`
                : error instanceof ProviderRequestError ||
                    error instanceof CodexProviderError
                  ? error.code
                  : error instanceof AgentInterfaceError
                    ? "WORKSPACE_CHAT_OUTPUT_INVALID"
                    : error instanceof ToolExecutionError
                      ? "WORKSPACE_CHAT_STEP_FAILED"
                      : error instanceof Error &&
                          /^(?:WORKSPACE_CHAT|WORKSPACE_SOURCE)_[A-Z0-9_]{1,110}$/u.test(
                            error.message,
                          )
                        ? error.message
                        : "WORKSPACE_CHAT_FAILED"
              : workspaceFileDraftRequested
                ? error instanceof ApiModelProviderError
                  ? `API_MODEL_${error.code}`
                  : error instanceof ProviderRequestError ||
                      error instanceof CodexProviderError
                    ? error.code
                    : error instanceof AgentInterfaceError
                      ? "WORKSPACE_FILE_DRAFT_OPTIMIZATION_INVALID"
                      : error instanceof Error &&
                          /^(?:WORKSPACE_FILE_DRAFT|OPTIMIZATION)_[A-Z0-9_]{1,110}$/u.test(
                            error.message,
                          )
                        ? error.message
                        : (optimizationFailure?.code ??
                          "WORKSPACE_FILE_DRAFT_FAILED")
                : controlledEvaluationErrorCode
                  ? controlledEvaluationErrorCode
                  : !retrievalCompleted
                    ? "GRAPH_RETRIEVAL_FAILED"
                    : error instanceof ApiModelProviderError
                      ? `API_MODEL_${error.code}`
                      : error instanceof ProviderRequestError
                        ? error.code
                        : error instanceof CodexProviderError
                          ? error.code
                          : storedOptimization?.success
                            ? (optimizationFailure?.code ??
                              "PROMPT_OPTIMIZATION_FAILED")
                            : "PROVIDER_ERROR";
    const remoteOutcomeUnknown =
      (error instanceof ControlledEvaluationInterruptedError &&
        error.remoteOutcomeUncertain) ||
      classifyRemoteOutcomeUnknown({
        code,
        remoteRequestActive: failedRemoteRequest !== null,
        providerHttpStatus:
          error instanceof ApiModelProviderError
            ? error.responseStatus
            : error instanceof ProviderRequestError
              ? error.diagnostics?.responseStatus
              : undefined,
        trustedCodexOutcomeMayBeUnknown:
          error instanceof CodexProviderError
            ? error.outcomeMayBeUnknown
            : undefined,
      });
    const attemptOutcomeUnknown =
      remoteOutcomeUnknown && failedRemoteRequest?.provider === run.provider;
    const workspaceOptimizerName =
      optimizerProvider === "campus_gateway"
        ? "Senopati"
        : optimizerProvider === "claude_cli"
          ? "Claude Code"
          : "Optimizer";
    const targetName = targetLabel(
      workspaceChatRequested
        ? storedWorkspaceChatTarget?.success
          ? (storedWorkspaceChatTarget.data?.provider ?? "codex_app_server")
          : "codex_app_server"
        : run.provider,
    );
    const errorSummary = remoteOutcomeUnknown
      ? failedRemoteRequest?.provider === "campus_gateway"
        ? failedRemoteRequest.stage === "file_draft_task_optimization"
          ? "Optimasi teks tugas oleh Senopati belum dipastikan. Isi file tidak dikirim ke Senopati; periksa status run sebelum mencoba lagi."
          : ((error instanceof ApiModelProviderError ||
            error instanceof ProviderRequestError
              ? promptOptimizationFailureDetails(
                  error,
                  true,
                  optimizerProvider ?? "campus_gateway",
                  run.provider,
                )?.summary
              : null) ??
            "Jawaban Senopati belum diterima sebelum batas waktu; hasil permintaan belum diketahui. Periksa status Run sebelum mencoba lagi.")
        : failedRemoteRequest?.stage.startsWith("controlled_")
          ? `Koneksi ${targetName} terputus selama evaluasi batch; hasil target yang sedang berjalan belum diketahui. Periksa status Run sebelum mencoba lagi.`
          : failedRemoteRequest?.stage === "codex_baseline_test"
            ? `Koneksi ${targetName} terputus saat mencoba prompt lama; hasil belum diketahui. Periksa status Run sebelum mencoba lagi.`
            : failedRemoteRequest?.stage === "codex_candidate_test"
              ? `Koneksi ${targetName} terputus saat mencoba prompt baru; hasil belum diketahui. Periksa status Run sebelum mencoba lagi.`
              : failedRemoteRequest?.stage === "workspace_file_draft_generation"
                ? `Hasil draf ${targetName} belum diketahui setelah koneksi terputus. Periksa status run sebelum mencoba lagi.`
                : "Hasil remote belum diketahui setelah request terputus. Periksa status Run sebelum mencoba lagi."
      : workspaceChatRequested
        ? code.startsWith("WORKSPACE_SOURCE_MANIFEST_")
          ? `Versi, checksum, atau izin berbagi sumber berubah sejak run dibuat. Tidak ada bukti dari versi baru yang dikirim ke ${targetName}; buat run baru dengan sumber yang diperbarui.`
          : code === "WORKSPACE_CHAT_SOURCE_SCOPE_MISMATCH"
            ? `${workspaceOptimizerName} meminta sumber di luar pilihan run. Tidak ada sumber tambahan yang dibaca atau dikirim ke ${targetName}.`
            : code === "WORKSPACE_CHAT_BUDGET_EXHAUSTED"
              ? `${workspaceOptimizerName} mencapai batas langkah untuk percakapan ini. Kirim pesan yang lebih terarah untuk mencoba lagi.`
              : code === "WORKSPACE_CHAT_TARGET_UNAVAILABLE"
                ? `Target ${targetName} belum terverifikasi atau tidak tersedia. Periksa koneksi ${targetName} di Pengaturan; ${workspaceOptimizerName} tidak akan menjawab sebagai pengganti.`
                : code === "WORKSPACE_CHAT_OUTPUT_INVALID"
                  ? `Keputusan optimasi ${workspaceOptimizerName} tidak sesuai format wajib. Coba lagi; jika berulang, periksa koneksi di Pengaturan.`
                  : code === "WORKSPACE_CHAT_STEP_FAILED"
                    ? "Salah satu langkah percakapan gagal. Periksa koneksi atau sumber yang dipilih, lalu coba lagi."
                    : error instanceof ApiModelProviderError
                      ? (promptOptimizationFailureDetails(
                          error,
                          false,
                          optimizerProvider ?? "campus_gateway",
                          run.provider,
                        )?.summary ??
                        "API optimizer tidak dapat menyelesaikan tahap wajib Workspace.")
                      : error instanceof ProviderRequestError ||
                          error instanceof CodexProviderError
                        ? (promptOptimizationFailureDetails(error)?.summary ??
                          "Provider tidak dapat menyelesaikan tahap wajib Workspace. Periksa koneksi di Pengaturan.")
                        : `${workspaceOptimizerName} tidak dapat menyelesaikan percakapan ini. Periksa koneksi di Pengaturan sebelum mencoba lagi.`
        : workspaceFileDraftRequested &&
            code === "WORKSPACE_FILE_DRAFT_OPTIMIZATION_INCOMPLETE"
          ? `Senopati tidak menghasilkan perubahan tugas yang teruji. Tidak ada draf ${targetName} yang dibuat.`
          : workspaceFileDraftRequested &&
              code === "WORKSPACE_FILE_DRAFT_OPTIMIZATION_INVALID"
            ? `Hasil optimasi tugas tidak valid. Tidak ada draf ${targetName} yang dibuat.`
            : code === "GRAPH_RETRIEVAL_FAILED"
              ? "Retrieval gagal; provider tidak menerima request tanpa packed source context."
              : error instanceof ControlledEvaluationInterruptedError
                ? "Evaluasi terkontrol terhenti. Status remote mengikuti kepastian hasil request yang sedang berjalan."
                : (optimizationFailure?.summary ??
                  `Provider mengembalikan error ${code}.`);
    const status = remoteOutcomeUnknown ? "interrupted_unknown" : "failed";
    const providerDiagnostics = safeProviderFailureDiagnostics(error);
    const failureTransition = await db.transaction(async (tx) => {
      const [lockedRun] = await tx
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(
          and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
        )
        .for("update");
      return transitionWhileRunIsActive(lockedRun?.status ?? null, async () => {
        await tx
          .update(schema.modelAttempts)
          .set({
            status: attemptOutcomeUnknown ? "interrupted_unknown" : "failed",
            errorCode:
              failedRemoteRequest &&
              failedRemoteRequest.provider !== run.provider
                ? null
                : code,
            remoteOutcomeKnown: !attemptOutcomeUnknown,
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.modelAttempts.projectId, projectId),
              eq(schema.modelAttempts.id, attempt.id),
            ),
          );
        await tx
          .update(schema.runs)
          .set({
            status,
            errorCode: code,
            errorSummary,
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.id, runId),
              eq(schema.runs.status, "running"),
            ),
          );
        const [last] = await tx
          .select({ sequence: max(schema.runEvents.sequence) })
          .from(schema.runEvents)
          .where(
            and(
              eq(schema.runEvents.projectId, projectId),
              eq(schema.runEvents.runId, runId),
            ),
          );
        await tx.insert(schema.runEvents).values({
          projectId,
          runId,
          sequence: (last?.sequence ?? 0) + 1,
          eventType: "run.failed",
          attemptId: attempt.id,
          payload: {
            status,
            errorCode: code,
            errorSummary,
            remoteOutcomeUnknown,
            failedProvider: failedRemoteRequest?.provider ?? null,
            failedStage: failedRemoteRequest?.stage ?? null,
            ...(providerDiagnostics ? { providerDiagnostics } : {}),
          },
        });
      });
    });
    if (!failureTransition.applied) {
      log("run_failure_ignored", { runId });
      return;
    }
    log("run_failed", {
      runId,
      errorCode: code,
      errorType: error instanceof Error ? error.name : "UnknownError",
      // Diagnostic only: first line of the error message, bounded in length.
      errorMessage:
        error instanceof Error
          ? (error.message.split("\n")[0] ?? "").slice(0, 240)
          : null,
      remoteOutcomeUnknown,
      failedProvider: failedRemoteRequest?.provider ?? null,
      failedStage: failedRemoteRequest?.stage ?? null,
    });
  } finally {
    await statusWatcher.stop();
    await codexRuntime?.session.close();
  }
}

async function dispatchOutboxBatch(): Promise<void> {
  const client = await pool.connect();
  let batch: Array<{ id: string; eventType: string; payload: unknown }> = [];
  try {
    await client.query("begin");
    const result = await client.query<{
      id: string;
      eventType: string;
      payload: unknown;
    }>(
      `select id, event_type as "eventType", payload from outbox
       where state = 'pending' or (state = 'dispatching' and created_at < now() - interval '1 minute')
       order by created_at
       limit $1 for update skip locked`,
      [20],
    );
    batch = result.rows;
    if (batch.length) {
      await client.query(
        "update outbox set state = 'dispatching', attempts = attempts + 1 where id = any($1::uuid[])",
        [batch.map((row) => row.id)],
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    log("outbox_claim_failed", {
      errorCode: error instanceof Error ? error.name : "UNKNOWN",
    });
    return;
  } finally {
    client.release();
  }

  for (const item of batch) {
    const job =
      item.eventType === "run.enqueue"
        ? (() => {
            const payload = RunJobSchema.safeParse(item.payload);
            return payload.success
              ? { name: "run.execute", data: payload.data }
              : null;
          })()
        : item.eventType === "graph.build.enqueue"
          ? (() => {
              const payload = GraphBuildJobSchema.safeParse(item.payload);
              return payload.success
                ? { name: "graph.build.execute", data: payload.data }
                : null;
            })()
          : item.eventType === "knowledge.embedding.enqueue"
            ? (() => {
                const payload = knowledgeEmbeddingJobFromOutbox(
                  item.eventType,
                  item.payload,
                );
                return payload
                  ? { name: "knowledge.embedding.execute", data: payload }
                  : null;
              })()
            : null;
    if (!job) {
      await pool.query("update outbox set state = 'failed' where id = $1", [
        item.id,
      ]);
      log("outbox_payload_rejected", { outboxId: item.id });
      continue;
    }
    try {
      const retryOptions =
        job.name === "knowledge.embedding.execute"
          ? KNOWLEDGE_EMBEDDING_QUEUE_OPTIONS
          : { attempts: 1 };
      await queue.add(job.name, job.data, {
        jobId: item.id,
        ...retryOptions,
      });
      await pool.query(
        "update outbox set state = 'delivered', delivered_at = now() where id = $1",
        [item.id],
      );
    } catch (error) {
      await pool.query("update outbox set state = 'pending' where id = $1", [
        item.id,
      ]);
      log("outbox_enqueue_failed", {
        outboxId: item.id,
        errorCode: error instanceof Error ? error.name : "UNKNOWN",
      });
    }
  }
}

const RUN_RECOVERY_GRACE_PERIOD_MS = 2 * 60 * 1_000;
const LIVE_QUEUE_STATES = new Set([
  "active",
  "waiting",
  "delayed",
  "paused",
  "waiting-children",
  "prioritized",
]);

const KNOWLEDGE_MAINTENANCE_SOURCE_BATCH_SIZE = 500;
let knowledgeMaintenanceInProgress = false;
let knowledgeEmbeddingBackfillFinished = false;

function activeKnowledgeSourceQuery() {
  return db
    .select({
      projectId: schema.documents.projectId,
      sourceId: schema.documents.id,
      documentVersionId: schema.documentVersions.id,
    })
    .from(schema.documents)
    .innerJoin(
      schema.documentVersions,
      and(
        eq(schema.documentVersions.projectId, schema.documents.projectId),
        eq(schema.documentVersions.documentId, schema.documents.id),
        eq(schema.documentVersions.id, schema.documents.activeVersionId),
      ),
    )
    .where(
      and(
        isNull(schema.documents.deletedAt),
        eq(schema.documentVersions.eligible, true),
        isNull(schema.documentVersions.retiredAt),
      ),
    )
    .orderBy(asc(schema.documents.projectId), asc(schema.documents.id));
}

async function knowledgeEmbeddingEventIsLive(
  eventId: string,
  state: string,
): Promise<boolean> {
  if (state === "pending" || state === "dispatching") return true;
  if (state !== "delivered") return false;
  try {
    const job = await queue.getJob(eventId);
    return Boolean(job && LIVE_QUEUE_STATES.has(await job.getState()));
  } catch {
    // Treat queue inspection failures conservatively to avoid duplicate egress.
    return true;
  }
}

async function enqueueKnowledgeEmbeddingBackfill(source: {
  projectId: string;
  sourceId: string;
  documentVersionId: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, source.projectId))
      .limit(1)
      .for("update");
    if (!project) return false;
    const [existing] = await tx
      .select({
        id: schema.outbox.id,
        state: schema.outbox.state,
      })
      .from(schema.outbox)
      .where(
        and(
          eq(schema.outbox.projectId, source.projectId),
          eq(schema.outbox.aggregateId, source.sourceId),
          eq(schema.outbox.eventType, "knowledge.embedding.enqueue"),
          sql`${schema.outbox.payload}->>'documentVersionId' = ${source.documentVersionId}`,
        ),
      )
      .orderBy(desc(schema.outbox.createdAt))
      .limit(1);
    if (
      existing &&
      (await knowledgeEmbeddingEventIsLive(existing.id, existing.state))
    ) {
      return false;
    }
    await tx.insert(schema.outbox).values({
      projectId: source.projectId,
      aggregateId: source.sourceId,
      eventType: "knowledge.embedding.enqueue",
      payload: {
        projectId: source.projectId,
        sourceId: source.sourceId,
        documentVersionId: source.documentVersionId,
      },
    });
    return true;
  });
}

async function backfillKnowledgeEmbeddings(): Promise<number> {
  if (
    !campusEmbeddingRuntime.provider ||
    !campusEmbeddingRuntime.requestedModel
  )
    return 0;

  const rows = await activeKnowledgeSourceQuery();
  const sourcesByProject = new Map<
    string,
    Array<{ projectId: string; sourceId: string; documentVersionId: string }>
  >();
  for (const row of rows) {
    const sources = sourcesByProject.get(row.projectId) ?? [];
    sources.push(row);
    sourcesByProject.set(row.projectId, sources);
  }

  let enqueued = 0;
  for (const [projectId, sources] of sourcesByProject) {
    for (
      let offset = 0;
      offset < sources.length;
      offset += KNOWLEDGE_MAINTENANCE_SOURCE_BATCH_SIZE
    ) {
      const batch = sources.slice(
        offset,
        offset + KNOWLEDGE_MAINTENANCE_SOURCE_BATCH_SIZE,
      );
      const readiness = await getKnowledgeEmbeddingIndexReadiness(db, {
        projectId,
        selectedSourceIds: batch.map((source) => source.sourceId),
      });
      const readinessBySource = new Map(
        readiness.map((source) => [source.sourceId, source.status]),
      );
      for (const source of batch) {
        if (readinessBySource.get(source.sourceId) === "ready") continue;
        if (await enqueueKnowledgeEmbeddingBackfill(source)) enqueued += 1;
      }
    }
  }
  return enqueued;
}

async function scheduleAutomaticGraphBuild(projectId: string): Promise<void> {
  const sources = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .innerJoin(
      schema.documentVersions,
      and(
        eq(schema.documentVersions.projectId, schema.documents.projectId),
        eq(schema.documentVersions.documentId, schema.documents.id),
        eq(schema.documentVersions.id, schema.documents.activeVersionId),
      ),
    )
    .where(
      and(
        eq(schema.documents.projectId, projectId),
        isNull(schema.documents.deletedAt),
        eq(schema.documentVersions.eligible, true),
        isNull(schema.documentVersions.retiredAt),
      ),
    )
    .orderBy(asc(schema.documents.id));
  const sourceIds = sources.map((source) => source.id);
  if (!sourceIds.length) return;

  const campus = campusProviderFromEnvironment();
  const apiKey = process.env.PROMPTLAB_CAMPUS_API_KEY?.trim() || null;
  if (!apiKey || !campus?.requestedModel) return;
  const [connection] = await db
    .select({
      id: schema.providerConnections.id,
      status: schema.providerConnections.connectionStatus,
      model: schema.providerConnections.requestedModel,
    })
    .from(schema.providerConnections)
    .where(
      and(
        eq(schema.providerConnections.projectId, projectId),
        eq(schema.providerConnections.provider, "campus_gateway"),
        eq(schema.providerConnections.role, "optimizer"),
      ),
    )
    .limit(1);
  if (
    !connection ||
    connection.status !== "verified" ||
    connection.model !== campus.requestedModel
  ) {
    return;
  }

  const preview = await previewGraphBuild(
    db,
    projectId,
    { sourceIds, requestedModel: campus.requestedModel },
    { keyConfigured: true, environmentModel: campus.requestedModel },
  );
  if (!preview.providerReady || !preview.requestedModel) return;
  const activeSnapshot = await getActiveGraphSnapshot(db, projectId);
  const activeSnapshotSourceIds = Array.isArray(activeSnapshot?.sourceManifest)
    ? activeSnapshot.sourceManifest.flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const documentId = (item as Record<string, unknown>).documentId;
        return typeof documentId === "string" ? [documentId] : [];
      })
    : [];
  const activeSnapshotCoversAllSources =
    activeSnapshotSourceIds.length === sourceIds.length &&
    sourceIds.every((sourceId) => activeSnapshotSourceIds.includes(sourceId));
  if (
    activeSnapshot?.state === "active" &&
    activeSnapshotCoversAllSources &&
    (await graphSnapshotIsCurrent(db, projectId, activeSnapshot.sourceManifest))
  ) {
    return;
  }
  const recentBuilds = await db
    .select({
      state: schema.graphBuilds.state,
      requestedAt: schema.graphBuilds.requestedAt,
      finishedAt: schema.graphBuilds.finishedAt,
    })
    .from(schema.graphBuilds)
    .where(
      and(
        eq(schema.graphBuilds.projectId, projectId),
        eq(schema.graphBuilds.sourceManifestHash, preview.sourceManifestHash),
      ),
    )
    .orderBy(desc(schema.graphBuilds.requestedAt))
    .limit(100);
  const latestBuild = recentBuilds[0];
  if (
    latestBuild &&
    ["queued", "extracting", "validating", "ready_to_activate"].includes(
      latestBuild.state,
    )
  ) {
    return;
  }
  if (
    latestBuild &&
    ["failed", "partial", "cancelled"].includes(latestBuild.state)
  ) {
    const failureCount = recentBuilds.filter((build) =>
      ["failed", "partial", "cancelled"].includes(build.state),
    ).length;
    const retryDelayMs = Math.min(
      2 * 60 * 1_000,
      15 * 1_000 * 2 ** Math.min(Math.max(failureCount - 1, 0), 4),
    );
    const failedAt = latestBuild.finishedAt ?? latestBuild.requestedAt;
    if (Date.now() - failedAt.getTime() < retryDelayMs) return;
  }
  const result = await enqueueGraphBuild(db, {
    projectId,
    sourceIds,
    requestedModel: preview.requestedModel,
    maxModelCalls: preview.maxModelCalls,
    idempotencyKey: `automatic-graphrag:${preview.sourceManifestHash}:${Date.now()}`,
    providerConnectionId: connection.id,
  });
  if (result.created) {
    log("automatic_graph_build_enqueued", {
      projectId,
      buildId: result.buildId,
      sourceCount: preview.sourceCount,
      chunkCount: preview.chunkCount,
    });
  }
}

async function scheduleAutomaticGraphBuilds(): Promise<void> {
  const rows = await activeKnowledgeSourceQuery();
  const projectIds = [...new Set(rows.map((row) => row.projectId))];
  for (const projectId of projectIds) {
    try {
      await scheduleAutomaticGraphBuild(projectId);
    } catch (error) {
      log("automatic_graph_build_schedule_failed", {
        projectId,
        errorCode:
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string"
            ? error.code
            : error instanceof Error
              ? error.name
              : "UNKNOWN",
      });
    }
  }
}

async function runKnowledgeMaintenance(): Promise<void> {
  if (knowledgeMaintenanceInProgress) return;
  knowledgeMaintenanceInProgress = true;
  try {
    if (
      !knowledgeEmbeddingBackfillFinished &&
      campusEmbeddingRuntime.provider &&
      campusEmbeddingRuntime.requestedModel
    ) {
      const enqueued = await backfillKnowledgeEmbeddings();
      knowledgeEmbeddingBackfillFinished = true;
      log("knowledge_embedding_backfill_finished", { enqueued });
    }
    await scheduleAutomaticGraphBuilds();
  } catch (error) {
    log("knowledge_maintenance_failed", {
      errorCode: error instanceof Error ? error.name : "UNKNOWN",
    });
  } finally {
    knowledgeMaintenanceInProgress = false;
  }
}

let runRecoveryInProgress = false;

async function recoverOrphanedRunningRuns(): Promise<void> {
  if (runRecoveryInProgress) return;
  runRecoveryInProgress = true;
  try {
    const cutoff = new Date(Date.now() - RUN_RECOVERY_GRACE_PERIOD_MS);
    const candidates = await db
      .select({
        id: schema.runs.id,
        projectId: schema.runs.projectId,
        provider: schema.runs.provider,
      })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.status, "running"),
          lt(schema.runs.startedAt, cutoff),
        ),
      )
      .limit(100);
    if (!candidates.length) return;

    const runIds = candidates.map((run) => run.id);
    const enqueueEvents = await db
      .select({
        id: schema.outbox.id,
        aggregateId: schema.outbox.aggregateId,
      })
      .from(schema.outbox)
      .where(
        and(
          inArray(schema.outbox.aggregateId, runIds),
          eq(schema.outbox.eventType, "run.enqueue"),
        ),
      );
    const jobIdsByRun = new Map<string, string[]>();
    for (const event of enqueueEvents) {
      const jobIds = jobIdsByRun.get(event.aggregateId) ?? [];
      jobIds.push(event.id);
      jobIdsByRun.set(event.aggregateId, jobIds);
    }

    for (const run of candidates) {
      const jobIds = jobIdsByRun.get(run.id) ?? [];
      // Only recover runs owned by the normal run.execute queue. Graph builds
      // create their own graph.build.execute jobs and do not have run.enqueue
      // events, so treating an empty list as an orphan would interrupt them.
      if (!jobIds.length) continue;
      let hasLiveJob = false;
      for (const jobId of jobIds) {
        const job = await queue.getJob(jobId);
        if (job && LIVE_QUEUE_STATES.has(await job.getState())) {
          hasLiveJob = true;
          break;
        }
      }
      if (hasLiveJob) continue;

      const interrupted = await markInterruptedRunAfterRedelivery({
        projectId: run.projectId,
        runId: run.id,
        provider: run.provider,
      });
      if (interrupted) {
        log("orphaned_run_marked_interrupted", {
          projectId: run.projectId,
          runId: run.id,
          errorCode: "WORKER_INTERRUPTED",
        });
      }
    }
  } catch (error) {
    log("orphaned_run_recovery_failed", {
      errorCode: error instanceof Error ? error.name : "UNKNOWN",
    });
  } finally {
    runRecoveryInProgress = false;
  }
}

const runRecoveryTimer = setInterval(() => {
  void recoverOrphanedRunningRuns();
}, 60_000);
void recoverOrphanedRunningRuns();

const worker = new Worker(
  queueName,
  async (job: Job) => {
    if (job.name === "run.execute") return executeRun(job.data);
    if (job.name === "knowledge.embedding.execute") {
      const payload = KnowledgeEmbeddingJobSchema.safeParse(job.data);
      if (!payload.success) throw new Error("KNOWLEDGE_EMBEDDING_JOB_INVALID");
      const outcome = await executeKnowledgeEmbeddingJob({
        db,
        job: payload.data,
        adapter: campusEmbeddingRuntime.provider,
        requestedModel: campusEmbeddingRuntime.requestedModel,
        unavailableReason: campusEmbeddingRuntime.unavailableReason,
      });
      try {
        await scheduleAutomaticGraphBuild(outcome.projectId);
      } catch (error) {
        log("automatic_graph_build_schedule_failed", {
          projectId: outcome.projectId,
          errorCode:
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof error.code === "string"
              ? error.code
              : error instanceof Error
                ? error.name
                : "UNKNOWN",
        });
      }
      const maxAttempts = job.opts.attempts ?? 1;
      const retryDecision = knowledgeEmbeddingRetryDecision(
        outcome,
        job.attemptsMade,
        maxAttempts,
      );
      if (retryDecision === "retry") {
        log("knowledge_embedding_job_retrying", {
          projectId: outcome.projectId,
          sourceId: outcome.sourceId,
          documentVersionId: outcome.documentVersionId,
          attempt: job.attemptsMade + 1,
          maxAttempts,
          reason: outcome.reason,
        });
        throw new Error("KNOWLEDGE_EMBEDDING_RETRYABLE");
      }
      if (retryDecision === "exhausted") {
        log("knowledge_embedding_retries_exhausted", {
          projectId: outcome.projectId,
          sourceId: outcome.sourceId,
          documentVersionId: outcome.documentVersionId,
          attempt: job.attemptsMade + 1,
          maxAttempts,
          reason: outcome.reason,
        });
        const error = new Error("KNOWLEDGE_EMBEDDING_RETRIES_EXHAUSTED");
        error.name = "KnowledgeEmbeddingRetriesExhaustedError";
        throw error;
      }
      log("knowledge_embedding_job_finished", {
        projectId: outcome.projectId,
        sourceId: outcome.sourceId,
        documentVersionId: outcome.documentVersionId,
        status: outcome.status,
        chunkCount: outcome.chunkCount,
        embeddedChunkCount: outcome.embeddedChunkCount,
        reason: outcome.reason,
      });
      return outcome;
    }
    if (job.name === "graph.build.execute") {
      const campus = campusConfigurationFromEnvironment();
      return executeGraphBuild(db, job.data, {
        adapter: campus
          ? new CampusChatProvider({ ...campus, disableThinking: true })
          : null,
        apiKey: campus?.apiKey ?? null,
        keyConfigured: Boolean(campus?.apiKey),
        configuredModel: campus?.requestedModel ?? null,
      });
    }
    throw new Error("Invalid queue job name");
  },
  {
    connection: workerConnection,
    concurrency: 2,
    autorun: true,
  },
);

const readinessServer = startWorkerReadinessServer(
  Number(process.env.PROMPTLAB_WORKER_HEALTH_PORT ?? "3001"),
  async () => {
    let database = false;
    let migrations = false;

    try {
      const result = await pool.query(
        "select to_regclass('public.projects') as projects",
      );
      database = true;
      migrations = Boolean(result.rows[0]?.projects);
    } catch {
      // Health responses expose readiness state, not connection details.
    }

    return {
      database,
      migrations,
      redis: workerConnection.status === "ready",
      consumer: worker.isRunning(),
    };
  },
);

worker.on("failed", (job, error) => {
  if (job && job.attemptsMade < (job.opts.attempts ?? 1)) return;
  log("queue_job_failed", {
    jobId: job?.id ?? null,
    errorCode: error.name,
  });
});

const dispatchTimer = setInterval(() => {
  void dispatchOutboxBatch();
}, 1_000);
void dispatchOutboxBatch();
const knowledgeMaintenanceTimer = setInterval(() => {
  void runKnowledgeMaintenance();
}, 30_000);
void runKnowledgeMaintenance();
log("worker_started", {
  queue: queueName,
  concurrency: 2,
  knowledgeEmbeddingAttempts: KNOWLEDGE_EMBEDDING_QUEUE_OPTIONS.attempts,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(dispatchTimer);
  clearInterval(knowledgeMaintenanceTimer);
  clearInterval(runRecoveryTimer);
  log("worker_shutdown_started", { signal });
  await new Promise<void>((resolve) => readinessServer.close(() => resolve()));
  await worker.close();
  await queue.close();
  await Promise.all([queueConnection.quit(), workerConnection.quit()]);
  await pool.end();
  process.exit(0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
