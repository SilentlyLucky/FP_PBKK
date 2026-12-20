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
  expandAdjacentKnowledgeEvidence,
  GRAPH_RETRIEVAL_HARD_BOUNDS,
  getActiveGraphSnapshot,
  getKnowledgeEmbeddingIndexReadiness,
  graphSnapshotIsCurrent,
  previewGraphBuild,
  retrieveKnowledgeContext,
  type RetrievalEvidence,
  isWorkspaceSourceManifestCurrent,
  schema,
} from "@promptlab/db";
import {
  CampusEmbeddingProvider,
  CampusChatProvider,
  ApiModelProviderError,
  ProviderRequestError,
  aggregateUsageProvenance,
  DEFAULT_CAMPUS_PROVIDER_LIMITS,
  estimateCampusPromptTokenUpperBoundFromUtf8Bytes,
  campusProviderLimitsFromEnvironment,
  campusEmbeddingConfigurationFromEnvironment,
  campusProviderFromEnvironment,
  campusOptimizerTimeoutMsFromEnvironment,
  claudeCliTargetVerificationMatches,
  vllmTargetVerificationMatches,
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
  WORKSPACE_CHAT_BUDGET,
  optimizePromptAutomatically,
  runWorkspaceChatAgent,
  OptimizationFrozenExecutionSnapshotSchema,
  type OptimizationInvocation,
  type OptimizationFrozenExecutionSnapshot,
  type OptimizationTargetRecommendation,
  type OptimizationTargetSelectionEvidence,
  type OptimizationUsage,
  sha256Text,
} from "@promptlab/agent";
import {
  ToolExecutionError,
  type AgentScope,
  type ToolHandlers,
} from "@promptlab/tools";
import { z } from "zod";

import { executeGraphBuild } from "./graph-build.ts";
import {
  frozenOptimizerConnectionMatches,
  resolveFrozenOptimizerSelection,
} from "./optimizer-selection.ts";
import { workspaceOptimizerCallMetrics } from "./workspace-chat-metrics.ts";
import {
  mapWorkspaceChunks,
  parseWorkspaceResourceRecommendation,
  readWorkspaceHostMetrics,
  readWorkspaceVllmMetrics,
  splitWorkspaceChunks,
  workspaceResourceLimit,
} from "./workspace-chunk-planner.ts";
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
import {
  completeWorkspaceChatDecision,
  canAttemptWorkspacePromptRewrite,
  parseWorkspaceChatRewriteReview,
  parseWorkspaceChatPlannerAction,
  plannerActionJsonSchema,
  plannerRetryInstruction,
  workspaceChatOutputDetail,
  workspaceChatOutputIssue,
  selectWorkspacePromptRewrite,
  pruneWorkspacePromptSentences,
  workspaceChatAllowedTools,
  workspaceChatPlannerActionToAgentDecision,
  workspaceChatGenerationPolicyForPrompt,
  workspaceChatTrivialNoChangeFastPath,
  summarizeCampusRequestTelemetry,
} from "./workspace-chat-decision.ts";
import { withProviderInferenceReservation } from "./provider-campaign.ts";
import { buildWorkspaceChatOptimizationEvidence } from "./workspace-chat-evidence.ts";
import {
  buildBudgetedWorkspaceChatRewriteReviewPrompt,
  buildBudgetedWorkspaceChatRewritePrompt,
  buildBudgetedWorkspaceChatPrompt,
  vllmWorkspaceChatTokenCounter,
  compactWorkspaceToolResultForPlanner,
  createWorkspaceKnowledgeEvidencePreview,
  createWorkspaceSourceReadObservation,
  utf8ByteLength,
  vllmWorkspaceChatProviderLimitsFromEnvironment,
  WORKSPACE_CHAT_MAX_RETAINED_TOOL_RESULT_BYTES,
  workspaceRetrievalHasMore,
} from "./workspace-chat-context.ts";
import {
  appendTraceStep,
  compactTrace,
  type WorkspaceChatTraceStep,
} from "./workspace-chat-trace.ts";
import { WorkspaceSourceCursorStore } from "./workspace-source-pagination.ts";
import {
  WorkspaceRetrievalCache,
  workspaceRetrievalCacheKey,
} from "./workspace-retrieval-cache.ts";
import {
  buildWorkspaceOptimizerSystemMessage,
  workspaceChatNeedsCompareSkill,
} from "./workspace-runtime-guidance.ts";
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
  resolveWorkspaceChatTargetSelection,
} from "./optimization-target-selection.ts";
import {
  executeChatTargetTurn,
  isChatTargetSession,
  openChatTarget,
  type ChatTargetSession,
  type TargetTurnResult,
} from "./claude-target.ts";
import { createOptimizationGraphToolHandlers } from "./optimization-graph-tools.ts";
import { createVerifiedMemorySearchHandler } from "./verified-memory-tools.ts";
import { assertWorkspaceSourceManifestCurrentForOptimizerEgress } from "./workspace-source-egress.ts";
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
  buildWorkspaceTargetInput,
  buildWorkspaceEvidenceTargetContext,
  createWorkspaceTargetEvidencePack,
  createWorkspaceSourceDetailEvidencePack,
  createWorkspaceGraphTargetEvidencePack,
  createWorkspaceGraphSearchHandler,
  WORKSPACE_TARGET_CONTEXT_BYTE_BUDGET,
  type WorkspaceGraphEvidencePack,
  type WorkspaceTargetEvidencePack,
  type WorkspaceTargetInputArtifact,
} from "./workspace-graph-context.ts";
import {
  ensureWorkspaceTargetSourceRetrieval,
  trackWorkspaceSearch,
  type WorkspaceSearchReporter,
  resolveWorkspaceTargetRetrievalSourceIds,
  retrieveWorkspaceTargetSourceContext,
  workspaceTargetRetrievalSatisfiesTargetPreparation,
} from "./workspace-target-retrieval.ts";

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

function targetVerificationMatches(
  provider: TargetProviderId,
  snapshot: unknown,
  requestedModel: string,
): boolean {
  if (provider === "vllm_local")
    return vllmTargetVerificationMatches(snapshot, requestedModel);
  return provider === "claude_cli"
    ? claudeCliTargetVerificationMatches(snapshot, requestedModel)
    : codexVerificationMatchesConfiguration(snapshot, requestedModel);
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
  let workspaceTargetRuntime: Awaited<
    ReturnType<typeof prepareCodexTarget>
  > | null = null;
  try {
    await statusWatcher.initialCheck;
    assertRunActive(statusWatcher.signal);
    if (workspaceChatRequested) {
      retrievalCompleted = true;
      const targetConfiguration = storedWorkspaceChatTarget!.data;
      const workspaceTargetProvider: TargetProviderId =
        targetConfiguration?.provider ?? "codex_app_server";
      const selectedSourceIds = [...storedSelection.data.sourceIds];
      const requestedRetrievalStrategy = storedSelection.data.strategy;
      if (!workspaceSourceManifest) {
        throw new Error("WORKSPACE_SOURCE_MANIFEST_MISSING");
      }
      const verifiedMemorySearch = createVerifiedMemorySearchHandler({
        db,
        sourceIds: selectedSourceIds,
        sourceManifest: workspaceSourceManifest,
      });
      const graphRetrievalRequired =
        requestedRetrievalStrategy === "graph" && selectedSourceIds.length > 0;
      const autoRetrieval =
        requestedRetrievalStrategy === "auto" && selectedSourceIds.length > 0;
      const graphSnapshotId = storedSelection.data.snapshotId ?? null;
      if (
        graphRetrievalRequired &&
        (!selectedSourceIds.length || !graphSnapshotId)
      ) {
        throw new Error("WORKSPACE_CHAT_GRAPH_RETRIEVAL_UNAVAILABLE");
      }
      const allowedChunkIds = new Set<string>();
      const sourceChunks = new Map<
        string,
        {
          sourceId: string;
          sourceName: string;
          text: string;
          retrievalEvidence: RetrievalEvidence;
          targetEvidencePack: WorkspaceTargetEvidencePack;
        }
      >();
      const selectedManifestSources = workspaceSourceManifest.sources
        .filter((source) => selectedSourceIds.includes(source.documentId))
        .sort((left, right) => left.documentId.localeCompare(right.documentId));
      const selectedManifestHash = sha256Text(
        JSON.stringify({
          runId,
          selectedSourceIds,
          sources: selectedManifestSources,
        }),
      );
      const sourceSelectionRef = `sel_${sha256Text(
        `${runId}:${selectedManifestHash}`,
      ).slice(0, 20)}`;
      const sourceCursorStore = new WorkspaceSourceCursorStore(
        runId,
        selectedManifestHash,
      );
      const workspaceRetrievalCache = new WorkspaceRetrievalCache({
        maxEntries: 4,
        maxBytes: 64 * 1024,
      });
      const detailedSourceChunks = new Set<string>();
      const scope: AgentScope = {
        projectId,
        allowedSourceIds: new Set(selectedSourceIds),
        allowedChunkIds,
        allowedHistoryMessageIds: new Set(),
        developmentCaseIds: new Set(),
        candidateIds: new Set(),
        graphEntityIds: new Set(),
        graphAssertionIds: new Set(),
      };
      const workspaceGraphHandlers =
        selectedSourceIds.length > 0 &&
        (graphRetrievalRequired || autoRetrieval)
          ? createOptimizationGraphToolHandlers({
              db,
              sourceIds: selectedSourceIds,
              graphSnapshotId,
              runId,
              ...(workspaceSourceManifest
                ? { sourceManifest: workspaceSourceManifest.sources }
                : {}),
            })
          : null;
      const graphStatusHandler = workspaceGraphHandlers?.get_graph_status;
      const graphStatus = graphStatusHandler
        ? await graphStatusHandler({}, { scope, signal: statusWatcher.signal })
        : null;
      const graphRetrievalAvailable =
        typeof graphStatus === "object" &&
        graphStatus !== null &&
        "available" in graphStatus &&
        graphStatus.available === true;
      if (graphRetrievalRequired && !graphRetrievalAvailable) {
        throw new Error("WORKSPACE_CHAT_GRAPH_RETRIEVAL_UNAVAILABLE");
      }
      let effectiveRetrievalStrategy:
        "none" | "lexical" | "graph" | "full_context" | "hybrid" =
        selectedSourceIds.length
          ? requestedRetrievalStrategy === "auto"
            ? "none"
            : requestedRetrievalStrategy
          : "none";
      let retrievalRouteReason: string | null =
        autoRetrieval && !graphRetrievalAvailable
          ? graphSnapshotId
            ? "auto_graph_unavailable_at_worker_preflight"
            : "auto_graph_unavailable_at_enqueue"
          : null;
      const workspaceChatTraceSteps: WorkspaceChatTraceStep[] = [];
      const appendWorkspaceChatEvent = async (
        eventType:
          | "agent.action"
          | "agent.finished"
          | "tool.started"
          | "tool.completed"
          | "candidate.proposed"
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

      let optimizerCallCount = 0;
      let codexTargetCallCount = 0;
      const persistedCandidateHashes = new Set<string>();
      let latestOptimizerResponse: {
        responseModel: string | null;
        responseId: string | null;
      } | null = null;
      let latestTargetResponse: {
        responseModel: string | null;
        responseId: string | null;
        responseHash: string;
      } | null = null;
      let workspaceTargetEffortRecommendation: OptimizationTargetRecommendation | null =
        null;
      const graphEvidenceState: {
        current: WorkspaceGraphEvidencePack | null;
        target: WorkspaceGraphEvidencePack | null;
      } = { current: null, target: null };
      let latestTargetEvidenceStatus:
        | "evidence_included"
        | "no_evidence_found"
        | "retrieval_not_run"
        | "not_requested" = "not_requested";
      let latestTargetEvidence: WorkspaceTargetEvidencePack["evidence"] = [];
      let latestTargetTraceIds: string[] = [];
      const workspaceTargetEvidencePacks: WorkspaceTargetEvidencePack[] = [];
      let latestTargetContextHash: string | null = null;
      let latestTargetInputArtifact:
        (WorkspaceTargetInputArtifact & { targetInputHash: string }) | null =
        null;
      let selectedSourceRetrievalCompleted = false;
      let targetSourceRetrievalInProgress = false;
      const reportWorkspaceSearch: WorkspaceSearchReporter = (
        toolName,
        state,
      ) =>
        appendWorkspaceChatEvent(
          state === "started" ? "tool.started" : "tool.completed",
          {
            toolName,
            retrievalInitiatedBy: targetSourceRetrievalInProgress
              ? "target_preparation"
              : "planner",
            ...(state === "started"
              ? {}
              : {
                  resultSummary:
                    state === "failed"
                      ? { executionStatus: "failed" }
                      : { available: state === "completed" },
                }),
          },
        );
      const recordRetrievalRoute = async (input: {
        strategyUsed: "none" | "lexical" | "graph" | "full_context" | "hybrid";
        reason: string | null;
        initiatedBy?: "planner" | "target_preparation";
        fallbackReason?: string | null;
        evidenceCount?: number;
        pathCount?: number;
        estimatedContextTokens?: number;
      }) => {
        effectiveRetrievalStrategy = input.strategyUsed;
        retrievalRouteReason = input.reason;
        await appendWorkspaceChatEvent("agent.action", {
          phase: "knowledge_retrieval",
          strategyRequested: requestedRetrievalStrategy,
          strategyUsed: input.strategyUsed,
          retrievalReason: input.reason,
          ...(input.initiatedBy
            ? { retrievalInitiatedBy: input.initiatedBy }
            : {}),
          ...(input.fallbackReason
            ? { fallbackReason: input.fallbackReason }
            : {}),
          ...(input.evidenceCount === undefined
            ? {}
            : { evidenceCount: input.evidenceCount }),
          ...(input.pathCount === undefined
            ? {}
            : { pathCount: input.pathCount }),
          ...(input.estimatedContextTokens === undefined
            ? {}
            : { estimatedContextTokens: input.estimatedContextTokens }),
          summary:
            input.strategyUsed === "none"
              ? "Tidak ada pencarian sumber untuk pesan ini."
              : input.initiatedBy === "target_preparation"
                ? `Workspace menyiapkan konteks sumber terpilih sebelum memanggil ${targetLabel(workspaceTargetProvider)}.`
                : `${optimizerProvider === "campus_gateway" ? "Senopati" : "Optimizer"} memilih ${input.strategyUsed === "graph" ? "GraphRAG" : input.strategyUsed === "hybrid" ? "retrieval hybrid" : input.strategyUsed === "lexical" ? "pencarian leksikal" : "konteks sumber penuh"}.`,
        });
      };
      const appendWorkspaceProviderFailureTelemetry = async (input: {
        stage:
          | "workspace_chat_decision"
          | "workspace_chat_rewrite"
          | "workspace_chat_rewrite_review";
        modelCall: number;
        turn: number;
        telemetry: Record<string, unknown> | null;
      }) => {
        if (!input.telemetry) return;
        try {
          await appendWorkspaceChatEvent("agent.action", {
            phase: "senopati_provider_telemetry",
            stage: input.stage,
            modelCall: input.modelCall,
            turn: input.turn,
            telemetry: input.telemetry,
          });
        } catch {
          // Optional diagnostics must not replace a provider or run failure.
        }
      };
      const workspaceSignal = AbortSignal.any([
        statusWatcher.signal,
        AbortSignal.timeout(180_000),
      ]);
      const handlers: ToolHandlers = {
        search_verified_memory: async (args, context) => {
          assertRunActive(context.signal);
          return verifiedMemorySearch(args, context);
        },
        search_knowledge: async (
          { query, sourceIds: requestedSourceIds, limit },
          context,
        ) => {
          assertRunActive(context.signal);
          const requested = resolveWorkspaceTargetRetrievalSourceIds(
            requestedSourceIds,
            selectedSourceIds,
          );
          if (!requested.length) {
            return {
              resultCount: 0,
              limit,
              hasMore: false,
              truncated: false,
              evidence: [],
              reason: "no_sources_selected",
            };
          }
          if (
            requested.some((sourceId) => !selectedSourceIds.includes(sourceId))
          ) {
            throw new Error("WORKSPACE_CHAT_SOURCE_SCOPE_MISMATCH");
          }
          const requestedManifest = workspaceSourceManifest?.sources.filter(
            (source) => requested.includes(source.documentId),
          );
          if (
            !requestedManifest ||
            requestedManifest.length !== requested.length
          ) {
            throw new Error("WORKSPACE_SOURCE_MANIFEST_MISSING");
          }
          if (
            !(await isWorkspaceSourceManifestCurrent(
              db,
              projectId,
              workspaceSourceManifest,
            ))
          ) {
            throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
          }
          const cacheKey = workspaceRetrievalCacheKey({
            runId,
            query,
            strategy: requestedRetrievalStrategy,
            limit,
            selectedSourceIds: requested,
            sourceManifest: {
              ...workspaceSourceManifest,
              sources: requestedManifest,
            },
          });
          const cachedObservation = workspaceRetrievalCache.get(cacheKey);
          if (cachedObservation !== undefined) {
            const cachedRecord =
              typeof cachedObservation === "object" &&
              cachedObservation !== null &&
              !Array.isArray(cachedObservation)
                ? (cachedObservation as Record<string, unknown>)
                : null;
            const cachedEvidenceCount = Array.isArray(cachedRecord?.evidence)
              ? cachedRecord.evidence.length
              : 0;
            selectedSourceRetrievalCompleted ||=
              workspaceTargetRetrievalSatisfiesTargetPreparation({
                requestedStrategy: requestedRetrievalStrategy,
                retrievalQuery: query,
                originalTask: prompt.text,
                selectedSourceIds: selectedSourceIds,
                retrievedSourceIds: requested,
                evidenceCount: cachedEvidenceCount,
              });
            return cachedObservation;
          }
          const routeReason = targetSourceRetrievalInProgress
            ? retrievalRouteReason?.startsWith("auto_graph_unavailable")
              ? retrievalRouteReason
              : "workspace_target_preflight"
            : autoRetrieval
              ? (retrievalRouteReason ?? "senopati_selected_hybrid")
              : null;
          const retrievalAttempts = await retrieveWorkspaceTargetSourceContext({
            db,
            projectId,
            sourceIds: [...requested],
            sourceManifest: workspaceSourceManifest!,
            requestedStrategy: requestedRetrievalStrategy,
            originalTask: query,
            limit,
            graphSnapshotId: storedSelection.data.snapshotId ?? null,
            runId,
            maxEstimatedContextTokens:
              GRAPH_RETRIEVAL_HARD_BOUNDS.maxEstimatedContextTokens,
            embeddingAdapter: campusEmbeddingRuntime.provider,
            embeddingRequestedModel: campusEmbeddingRuntime.requestedModel,
            embeddingUnavailableReason:
              campusEmbeddingRuntime.unavailableReason,
          });
          selectedSourceRetrievalCompleted =
            selectedSourceRetrievalCompleted ||
            workspaceTargetRetrievalSatisfiesTargetPreparation({
              requestedStrategy: requestedRetrievalStrategy,
              retrievalQuery: query,
              originalTask: prompt.text,
              selectedSourceIds,
              retrievedSourceIds: requested,
              evidenceCount: retrievalAttempts.reduce(
                (count, attempt) => count + attempt.retrieval.evidence.length,
                0,
              ),
            });
          for (const attempt of retrievalAttempts) {
            const result = attempt.retrieval;
            const fallbackReason =
              attempt.fallbackReason ??
              (routeReason?.startsWith("auto_graph_unavailable")
                ? routeReason
                : null);
            workspaceTargetEvidencePacks.push(
              createWorkspaceTargetEvidencePack(
                result,
                requestedRetrievalStrategy,
                fallbackReason,
              ),
            );
            await recordRetrievalRoute({
              strategyUsed: result.strategyUsed,
              reason: routeReason,
              fallbackReason,
              evidenceCount: result.evidence.length,
              pathCount: result.paths.length,
              estimatedContextTokens: result.estimatedContextTokens,
              ...(targetSourceRetrievalInProgress
                ? { initiatedBy: "target_preparation" as const }
                : {}),
            });
            for (const evidence of result.evidence) {
              const targetEvidencePack =
                createWorkspaceSourceDetailEvidencePack(
                  result,
                  evidence.chunkId,
                  requestedRetrievalStrategy,
                  fallbackReason,
                );
              if (!targetEvidencePack) continue;
              allowedChunkIds.add(evidence.chunkId);
              sourceChunks.set(evidence.chunkId, {
                sourceId: evidence.documentId,
                sourceName: evidence.documentName,
                text: evidence.chunkContent,
                retrievalEvidence: evidence,
                targetEvidencePack,
              });
            }
          }
          const result = retrievalAttempts.at(-1)?.retrieval;
          if (!result) {
            throw new Error("WORKSPACE_CHAT_SOURCE_RETRIEVAL_UNAVAILABLE");
          }
          const evidencePreviews = result.evidence.map((item) =>
            createWorkspaceKnowledgeEvidencePreview(item, result.traceId),
          );
          const hasMore = workspaceRetrievalHasMore(result.clipping);
          const observation = {
            resultCount: result.evidence.length,
            limit,
            hasMore,
            truncated:
              hasMore === true ||
              evidencePreviews.some(
                (item) =>
                  item.previewTruncated === true ||
                  item.quoteTruncated === true,
              ),
            clipping: result.clipping,
            chunkIds: result.evidence.map((evidence) => evidence.chunkId),
            sourceIds: [...requested],
            strategy: result.strategyUsed,
            traceIds: retrievalAttempts.map((item) => item.retrieval.traceId),
            fallbackReason:
              retrievalAttempts.at(-1)?.fallbackReason ?? result.fallbackReason,
            evidence: evidencePreviews,
          };
          workspaceRetrievalCache.set(cacheKey, observation);
          return observation;
        },
        get_source: async (
          { chunkId, cursor, maxBytes, neighbor },
          context,
        ) => {
          assertRunActive(context.signal);
          const source = sourceChunks.get(chunkId);
          if (!source) {
            return { available: false, reason: "source_not_read_in_this_run" };
          }
          if (
            !selectedSourceIds.includes(source.sourceId) ||
            !(await isWorkspaceSourceManifestCurrent(
              db,
              projectId,
              workspaceSourceManifest,
            ))
          ) {
            throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
          }
          const evidence = source.retrievalEvidence;
          const sourcePackEvidence = source.targetEvidencePack.evidence[0];
          const frozenSource = workspaceSourceManifest.sources.find(
            (item) => item.documentId === source.sourceId,
          );
          if (
            !sourcePackEvidence ||
            !frozenSource ||
            frozenSource.documentVersionId !== evidence.documentVersionId ||
            frozenSource.documentVersion !== evidence.documentVersion ||
            frozenSource.checksum !== evidence.sourceChecksum ||
            sourcePackEvidence.chunkId !== evidence.chunkId ||
            sourcePackEvidence.documentVersionId !==
              evidence.documentVersionId ||
            sourcePackEvidence.sourceChecksum !== evidence.sourceChecksum
          ) {
            throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
          }
          if (!detailedSourceChunks.has(chunkId)) {
            workspaceTargetEvidencePacks.push(
              structuredClone(source.targetEvidencePack),
            );
            detailedSourceChunks.add(chunkId);
          }
          let adjacentEvidence: Record<string, unknown> | null = null;
          let adjacentClipping: Record<string, unknown> | null = null;
          let adjacentReason: string | null = null;
          if (neighbor && cursor === undefined) {
            const expansion = await expandAdjacentKnowledgeEvidence(db, {
              projectId,
              sourceIds: [source.sourceId],
              evidence: [evidence],
              sourceManifest: [frozenSource],
              direction: neighbor,
              maxNeighborsPerEvidence: 1,
              maxTotalEvidence: 2,
              maxTotalUtf8Bytes: 12 * 1024,
            });
            assertRunActive(context.signal);
            if (
              !(await isWorkspaceSourceManifestCurrent(
                db,
                projectId,
                workspaceSourceManifest,
              ))
            ) {
              throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
            }
            adjacentClipping = expansion.clipping;
            const adjacent = expansion.evidence[0];
            if (adjacent) {
              if (
                adjacent.documentId !== evidence.documentId ||
                adjacent.documentVersionId !== evidence.documentVersionId ||
                adjacent.documentVersion !== evidence.documentVersion ||
                adjacent.sourceChecksum !== evidence.sourceChecksum
              ) {
                throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
              }
              const adjacentTargetEvidencePack =
                createWorkspaceSourceDetailEvidencePack(
                  {
                    strategyUsed: source.targetEvidencePack.strategyUsed,
                    snapshotId: source.targetEvidencePack.snapshotId,
                    traceId: sourcePackEvidence.traceId,
                    fallbackReason: source.targetEvidencePack.fallbackReason,
                    evidence: [adjacent],
                  },
                  adjacent.chunkId,
                  source.targetEvidencePack.requestedStrategy,
                  source.targetEvidencePack.fallbackReason,
                );
              if (!adjacentTargetEvidencePack) {
                throw new Error("WORKSPACE_CHAT_SOURCE_RETRIEVAL_UNAVAILABLE");
              }
              sourceChunks.set(adjacent.chunkId, {
                sourceId: adjacent.documentId,
                sourceName: adjacent.documentName,
                text: adjacent.chunkContent,
                retrievalEvidence: adjacent,
                targetEvidencePack: adjacentTargetEvidencePack,
              });
              allowedChunkIds.add(adjacent.chunkId);
              if (!detailedSourceChunks.has(adjacent.chunkId)) {
                workspaceTargetEvidencePacks.push(
                  structuredClone(adjacentTargetEvidencePack),
                );
                detailedSourceChunks.add(adjacent.chunkId);
              }
              adjacentEvidence = {
                ...createWorkspaceKnowledgeEvidencePreview(
                  adjacent,
                  sourcePackEvidence.traceId,
                  400,
                ),
                heading: adjacent.heading ?? null,
              };
            } else {
              adjacentReason = "no_adjacent_chunk";
            }
          } else if (neighbor) {
            adjacentReason = "neighbor_only_on_first_page";
          }
          let page: ReturnType<typeof sourceCursorStore.read>;
          try {
            page = sourceCursorStore.read({
              runId,
              selectedManifestHash,
              chunkId: evidence.chunkId,
              sourceId: evidence.documentId,
              documentVersionId: evidence.documentVersionId,
              documentVersion: evidence.documentVersion,
              sourceChecksum: evidence.sourceChecksum,
              text: source.text,
              ...(cursor === undefined ? {} : { cursor }),
              ...(maxBytes === undefined ? {} : { maxBytes }),
            });
          } catch (error) {
            // A stale or invented cursor is a recoverable tool result, not a
            // reason to fail the whole run. The model may retry without it.
            if (
              error instanceof Error &&
              error.message === "WORKSPACE_CHAT_SOURCE_CURSOR_INVALID"
            ) {
              return { available: false, reason: "source_cursor_invalid" };
            }
            throw error;
          }
          const observation = createWorkspaceSourceReadObservation({
            sourceId: evidence.documentId,
            sourceName: evidence.documentName,
            sourceRef: evidence.sourceRef,
            chunkId: evidence.chunkId,
            documentVersionId: evidence.documentVersionId,
            documentVersion: evidence.documentVersion,
            sourceChecksum: evidence.sourceChecksum,
            pageNumber: evidence.pageNumber,
            traceId: sourcePackEvidence.traceId,
            heading: evidence.heading ?? null,
            quote: evidence.quote,
            text: page.text,
            page,
            maximumTextBytes: page.returnedBytes,
          });
          return {
            ...observation,
            ...(neighbor
              ? {
                  adjacent: {
                    direction: neighbor,
                    expanded: adjacentEvidence !== null,
                    ...(adjacentReason ? { reason: adjacentReason } : {}),
                    ...(adjacentEvidence ? { evidence: adjacentEvidence } : {}),
                    ...(adjacentClipping ? { clipping: adjacentClipping } : {}),
                  },
                }
              : {}),
          };
        },
        call_codex_target: async ({ prompt: targetPrompt }, context) => {
          assertRunActive(context.signal);
          if (!targetConfiguration) {
            return { available: false, status: "target_not_configured" };
          }
          if (codexTargetCallCount >= 1) {
            return { available: false, status: "target_call_limit_reached" };
          }
          const targetPolicy = providerPurposePolicy(
            workspaceTargetProvider,
            "target",
          );
          const [targetConnection] = await db
            .select({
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
                eq(
                  schema.providerConnections.provider,
                  workspaceTargetProvider,
                ),
                eq(schema.providerConnections.role, "target"),
              ),
            )
            .limit(1);
          if (
            targetConnection?.requestedModel !==
              targetConfiguration.requestedModel ||
            !providerConnectionMatchesPolicy(
              workspaceTargetProvider,
              targetConfiguration.requestedModel,
              targetPolicy,
              targetConnection,
            ) ||
            !targetVerificationMatches(
              workspaceTargetProvider,
              targetConnection.capabilitySnapshot,
              targetConfiguration.requestedModel,
            )
          ) {
            return { available: false, status: "target_not_verified" };
          }
          if (!workspaceTargetRuntime) {
            workspaceTargetRuntime = await prepareTarget(
              workspaceTargetProvider,
              targetConnection.capabilitySnapshot,
              targetConfiguration.requestedModel,
              targetConfiguration.reasoningEffort ?? undefined,
              {
                model: "selected",
                reasoningEffort:
                  targetConfiguration.reasoningEffortMode === "auto"
                    ? "auto"
                    : "selected",
              },
            );
          }
          if (targetConfiguration.reasoningEffortMode === "auto") {
            const resolvedTarget = resolveWorkspaceChatTargetSelection({
              models: workspaceTargetRuntime.models,
              requestedModel: targetConfiguration.requestedModel,
              reasoningEffort: targetConfiguration.reasoningEffort,
              reasoningEffortMode: "auto",
              recommendation:
                workspaceTargetEffortRecommendation?.modelId ===
                targetConfiguration.requestedModel
                  ? workspaceTargetEffortRecommendation.reasoningEffort
                  : null,
              observedAt: new Date().toISOString(),
            });
            workspaceTargetRuntime = {
              ...workspaceTargetRuntime,
              resolvedModel: resolvedTarget.model.id,
              sentReasoningEffort: resolvedTarget.sentReasoningEffort,
              targetSelection: resolvedTarget.evidence,
            };
          }
          targetSourceRetrievalInProgress = true;
          try {
            await ensureWorkspaceTargetSourceRetrieval({
              requestedStrategy: requestedRetrievalStrategy,
              sourceIds: selectedSourceIds,
              retrievalCompleted: selectedSourceRetrievalCompleted,
              onSearch: reportWorkspaceSearch,
              originalTask: prompt.text,
              handlers,
              context,
            });
          } finally {
            targetSourceRetrievalInProgress = false;
          }
          const started = performance.now();
          if (
            selectedSourceIds.length > 0 &&
            effectiveRetrievalStrategy === "none"
          ) {
            await recordRetrievalRoute({
              strategyUsed: "none",
              reason: "senopati_skipped_retrieval",
            });
          }
          const targetEvidenceContext = buildWorkspaceEvidenceTargetContext({
            prompt: targetPrompt,
            requestedStrategy: requestedRetrievalStrategy,
            sourceIds: selectedSourceIds,
            graphSnapshotId:
              effectiveRetrievalStrategy === "graph"
                ? (graphEvidenceState.current?.snapshotId ?? graphSnapshotId)
                : null,
            evidencePacks: workspaceTargetEvidencePacks,
            retrievalReason:
              retrievalRouteReason ??
              (selectedSourceIds.length === 0 ? "no_sources_selected" : null),
          });
          const targetInput = buildWorkspaceTargetInput({
            targetContext: targetEvidenceContext,
            sourceIds: selectedSourceIds,
            sourceManifest: workspaceSourceManifest,
          });
          const targetContextText = targetInput.text;
          await appendWorkspaceChatEvent("agent.action", {
            phase: "target_context_budget",
            summary: `Workspace menyiapkan konteks bukti terpilih untuk ${targetLabel(workspaceTargetProvider)}.`,
            targetInputBytes: utf8ByteLength(targetContextText),
            targetInputCharacters: targetContextText.length,
            evidenceBytes: targetEvidenceContext.evidenceBytes,
            evidenceCount: targetEvidenceContext.evidence.length,
            evidenceTruncated: targetEvidenceContext.truncated,
            byteBudget: WORKSPACE_TARGET_CONTEXT_BYTE_BUDGET,
            byteBudgetMethod: "utf8_bytes",
          });
          graphEvidenceState.target = graphEvidenceState.current
            ? {
                ...graphEvidenceState.current,
                evidence: graphEvidenceState.current.evidence,
              }
            : null;
          latestTargetEvidenceStatus = targetEvidenceContext.status;
          latestTargetEvidence = targetEvidenceContext.evidence;
          latestTargetTraceIds = targetEvidenceContext.traceIds;
          latestTargetContextHash = sha256Text(targetContextText);
          latestTargetInputArtifact = {
            ...targetInput.artifact,
            targetInputHash: latestTargetContextHash,
          };
          await appendWorkspaceChatEvent("agent.action", {
            phase: "answering",
            summary: "Model mulai menyusun jawaban.",
          });
          const response = await executeTargetTurn({
            session: workspaceTargetRuntime.session,
            cliVersion: workspaceTargetRuntime.cliVersion,
            codexHomeFingerprint: workspaceTargetRuntime.codexHomeFingerprint,
            expectedAccountFingerprint:
              workspaceTargetRuntime.accountFingerprint,
            requestedModel: workspaceTargetRuntime.resolvedModel,
            ...(workspaceTargetRuntime.sentReasoningEffort
              ? { reasoningEffort: workspaceTargetRuntime.sentReasoningEffort }
              : {}),
            text: targetContextText,
            signal: context.signal,
            beforeGeneration: async () => {
              assertRunActive(context.signal);
              if (
                selectedSourceIds.length > 0 &&
                (!workspaceSourceManifest ||
                  !(await isWorkspaceSourceManifestCurrent(
                    db,
                    projectId,
                    workspaceSourceManifest,
                  )))
              ) {
                throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
              }
              if (effectiveRetrievalStrategy === "graph") {
                const latestGraphStatus = graphStatusHandler
                  ? await graphStatusHandler(
                      {},
                      { scope, signal: context.signal },
                    )
                  : null;
                if (
                  typeof latestGraphStatus !== "object" ||
                  latestGraphStatus === null ||
                  !("available" in latestGraphStatus) ||
                  latestGraphStatus.available !== true
                ) {
                  throw new Error("WORKSPACE_CHAT_GRAPH_RETRIEVAL_UNAVAILABLE");
                }
              }
              if (
                process.env.PROMPTLAB_PROVIDER_VERIFICATION_CAMPAIGN?.trim()
              ) {
                await reserveTargetInferenceCall(workspaceTargetProvider);
              }
              activeRemoteRequest = {
                provider: workspaceTargetProvider,
                stage: "workspace_chat_target",
              };
              codexTargetCallCount += 1;
            },
          });
          activeRemoteRequest = null;
          latestTargetResponse = {
            responseModel: response.responseModel,
            responseId: response.turnId,
            responseHash: sha256Text(response.text),
          };
          const observedAt = new Date().toISOString();
          const usageSnapshot = codexUsageSnapshot(
            response.usage,
            response.turnId,
            observedAt,
          );
          const usage = optimizationUsage(
            usageSnapshot.inputTokens,
            usageSnapshot.outputTokens,
            targetContextText,
            response.text,
            observedAt,
          );
          await storeOptimizationUsage({
            projectId,
            runId,
            attemptId: attempt.id,
            provider: workspaceTargetProvider,
            purpose: "target",
            responseId: response.turnId,
            usage,
            observedAt,
          });
          await appendWorkspaceChatEvent("usage.snapshot", {
            provider: workspaceTargetProvider,
            purpose: "target",
            responseModel: response.responseModel,
            responseId: response.turnId,
            elapsedMs: Math.round(performance.now() - started),
            usage: usageSnapshot,
            targetCall: 1,
            reasoningEffortSelection:
              workspaceTargetRuntime.targetSelection.selection.reasoningEffort,
            reasoningEffort: workspaceTargetRuntime.sentReasoningEffort ?? null,
            effortResolution:
              workspaceTargetRuntime.targetSelection.effortResolution,
          });
          return {
            available: true,
            text: response.text,
            responseModel: response.responseModel,
            usage: usageSnapshot,
          };
        },
      };
      if (
        workspaceGraphHandlers &&
        graphSnapshotId &&
        graphRetrievalAvailable
      ) {
        const graphSearchHandler = createWorkspaceGraphSearchHandler({
          graphHandlers: workspaceGraphHandlers,
          snapshotId: graphSnapshotId,
          onEvidence: (pack) => {
            graphEvidenceState.current = pack;
            retrievalRouteReason = autoRetrieval
              ? "senopati_selected_graph"
              : null;
            workspaceTargetEvidencePacks.push(
              createWorkspaceGraphTargetEvidencePack(
                pack,
                requestedRetrievalStrategy === "auto" ? "auto" : "graph",
              ),
            );
          },
        });
        handlers.search_graph_entities = async (args, context) => {
          try {
            const result = await graphSearchHandler(args, context);
            const record =
              typeof result === "object" &&
              result !== null &&
              !Array.isArray(result)
                ? (result as Record<string, unknown>)
                : null;
            if (record?.available === true) {
              if (
                !workspaceSourceManifest ||
                !(await isWorkspaceSourceManifestCurrent(
                  db,
                  projectId,
                  workspaceSourceManifest,
                ))
              ) {
                throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
              }
              selectedSourceRetrievalCompleted = true;
              await recordRetrievalRoute({
                strategyUsed: "graph",
                reason: targetSourceRetrievalInProgress
                  ? "workspace_target_preflight"
                  : autoRetrieval
                    ? "senopati_selected_graph"
                    : null,
                ...(targetSourceRetrievalInProgress
                  ? { initiatedBy: "target_preparation" as const }
                  : {}),
                evidenceCount:
                  typeof record.evidenceCount === "number"
                    ? record.evidenceCount
                    : (graphEvidenceState.current?.evidence.length ?? 0),
                pathCount: graphEvidenceState.current?.paths?.length ?? 0,
              });
            }
            return result;
          } catch (error) {
            if (
              !autoRetrieval ||
              !(error instanceof Error) ||
              error.message !== "WORKSPACE_CHAT_GRAPH_RETRIEVAL_UNAVAILABLE"
            ) {
              throw error;
            }
            retrievalRouteReason = "auto_graph_unavailable_during_retrieval";
            const lexicalSearch = handlers.search_knowledge;
            if (!lexicalSearch) throw error;
            await appendWorkspaceChatEvent("agent.action", {
              phase: "graph_fallback",
              summary:
                "Peta hubungan tidak tersedia. Pencarian beralih ke isi dokumen.",
            });
            const result = await trackWorkspaceSearch(
              reportWorkspaceSearch,
              "search_knowledge",
              () => lexicalSearch({ query: args.query, limit: 5 }, context),
            );
            const lexicalResult =
              typeof result === "object" &&
              result !== null &&
              !Array.isArray(result)
                ? (result as Record<string, unknown>)
                : {};
            return {
              available: true,
              reason: null,
              resultCount:
                typeof lexicalResult.resultCount === "number"
                  ? lexicalResult.resultCount
                  : 0,
              entities: [],
              entityIds: [],
              assertionIds: [],
              paths: [],
              traceId:
                typeof lexicalResult.traceId === "string"
                  ? lexicalResult.traceId
                  : null,
              snapshotId: null,
              evidence: lexicalResult.evidence ?? [],
              evidenceCount: lexicalResult.evidenceCount ?? 0,
              strategyUsed: "lexical",
              fallbackReason: retrievalRouteReason,
            };
          }
        };
      }
      const workspaceChatGenerationPolicy =
        workspaceChatGenerationPolicyForPrompt(prompt.text);
      if (!optimizerProvider || !optimizerModel)
        throw new Error("WORKSPACE_CHAT_OPTIMIZER_UNAVAILABLE");
      const workspaceChatProviderLimits =
        optimizerProvider === "campus_gateway"
          ? campusProviderLimitsFromEnvironment(process.env)
          : optimizerProvider === "vllm_local"
            ? vllmWorkspaceChatProviderLimitsFromEnvironment(process.env)
            : DEFAULT_CAMPUS_PROVIDER_LIMITS;
      const optimizerChat = optimizerChatProviderFromEnvironment(
        optimizerProvider,
        optimizerModel,
        process.env,
        { disableThinking: workspaceChatGenerationPolicy.disableThinking },
      );
      if (!optimizerChat)
        throw new Error("WORKSPACE_CHAT_OPTIMIZER_UNAVAILABLE");
      if (!targetConfiguration) {
        throw new Error("WORKSPACE_CHAT_TARGET_UNAVAILABLE");
      }
      const targetPolicy = providerPurposePolicy(
        workspaceTargetProvider,
        "target",
      );
      const [preflightTargetConnection] = await db
        .select({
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
            eq(schema.providerConnections.provider, workspaceTargetProvider),
            eq(schema.providerConnections.role, "target"),
          ),
        )
        .limit(1);
      if (
        preflightTargetConnection?.requestedModel !==
          targetConfiguration.requestedModel ||
        !providerConnectionMatchesPolicy(
          workspaceTargetProvider,
          targetConfiguration.requestedModel,
          targetPolicy,
          preflightTargetConnection,
        ) ||
        !targetVerificationMatches(
          workspaceTargetProvider,
          preflightTargetConnection.capabilitySnapshot,
          targetConfiguration.requestedModel,
        )
      ) {
        throw new Error("WORKSPACE_CHAT_TARGET_UNAVAILABLE");
      }
      workspaceTargetRuntime = await prepareTarget(
        workspaceTargetProvider,
        preflightTargetConnection.capabilitySnapshot,
        targetConfiguration.requestedModel,
        targetConfiguration.reasoningEffort ?? undefined,
        {
          model: "selected",
          reasoningEffort:
            targetConfiguration.reasoningEffortMode === "auto"
              ? "auto"
              : "selected",
        },
      );
      assertRunActive(workspaceSignal);
      const agentResult = await runWorkspaceChatAgent({
        scope,
        handlers,
        signal: workspaceSignal,
        mandatoryOptimization: {
          originalPrompt: prompt.text,
          requireVerifiedMemorySearch: true,
          ...(graphRetrievalRequired ? { requireGraphSearch: true } : {}),
          ...(autoRetrieval ? { autoRetrieval: true } : {}),
        },
        maxPriorToolResultBytes: WORKSPACE_CHAT_MAX_RETAINED_TOOL_RESULT_BYTES,
        compactToolResultForPlanner: compactWorkspaceToolResultForPlanner,
        onEvent: async (event) => {
          if (
            event.type === "candidate.proposed" &&
            (event.candidate?.text.trim() === prompt.text.trim() ||
              (event.candidate &&
                persistedCandidateHashes.has(sha256Text(event.candidate.text))))
          ) {
            return;
          }
          const { type, ...payload } = event;
          await appendWorkspaceChatEvent(type, {
            ...payload,
            ...(type === "agent.action"
              ? {
                  phase: event.clarificationRequired
                    ? "clarification_required"
                    : "decision",
                  decisionOutcome: event.decisionOutcome,
                  provider: optimizerProvider,
                  purpose: "optimizer",
                  model: optimizerModel,
                }
              : {}),
            ...(event.toolName === "call_codex_target" &&
            (type === "tool.started" || type === "tool.completed") &&
            workspaceTargetRuntime
              ? {
                  provider: workspaceTargetRuntime.provider,
                  purpose: "target",
                  model: workspaceTargetRuntime.resolvedModel,
                }
              : {}),
          });
        },
        planner: async (context) => {
          assertRunActive(context.signal);
          await appendWorkspaceChatEvent("agent.action", {
            phase: "planning",
            turn: context.turn,
            summary:
              "Senopati memeriksa permintaan dan memilih langkah berikutnya.",
          });
          const allowSourceDetailLookup =
            context.turn >= 2 &&
            context.turn < WORKSPACE_CHAT_BUDGET.maxDecisionTurns - 1 &&
            allowedChunkIds.size > 0;
          const targetSelection = workspaceTargetRuntime
            ? {
                requestedModel: targetConfiguration.requestedModel,
                reasoningEffortMode:
                  targetConfiguration.reasoningEffortMode ?? "selected",
                supportedReasoningEfforts:
                  workspaceTargetRuntime.models.find(
                    (model) => model.id === targetConfiguration.requestedModel,
                  )?.supportedReasoningEfforts ?? [],
              }
            : null;
          const inlineRewrite =
            process.env.PROMPTLAB_WORKSPACE_INLINE_REWRITE === "1" &&
            optimizerProvider === "campus_gateway" &&
            selectedSourceIds.length === 0;
          const promptInput = {
            inlineRewrite,
            prompt: prompt.text,
            sourceIds: selectedSourceIds,
            sourceSelectionRef,
            retrievalStrategy: requestedRetrievalStrategy,
            graphRetrievalAvailable,
            targetAvailable: targetConfiguration !== null,
            targetSelection,
            turn: context.turn,
            allowSourceDetailLookup,
          };
          const availableTools = workspaceChatAllowedTools(promptInput);
          const verifiedMemoryResultIndex = context.priorToolNames.lastIndexOf(
            "search_verified_memory",
          );
          const verifiedMemoryResult =
            verifiedMemoryResultIndex >= 0
              ? context.priorToolResults[verifiedMemoryResultIndex]
              : null;
          const verifiedMemoryRecord =
            typeof verifiedMemoryResult === "object" &&
            verifiedMemoryResult !== null &&
            !Array.isArray(verifiedMemoryResult)
              ? (verifiedMemoryResult as Record<string, unknown>)
              : null;
          const verifiedMemoryEmpty =
            verifiedMemoryRecord?.available === true &&
            verifiedMemoryRecord.reason === "no_matching_verified_memories" &&
            verifiedMemoryRecord.resultCount === 0 &&
            Array.isArray(verifiedMemoryRecord.memories) &&
            verifiedMemoryRecord.memories.length === 0;
          const trivialFastPathReason =
            context.turn === 1
              ? workspaceChatTrivialNoChangeFastPath({
                  prompt: prompt.text,
                  hasSelectedSources: selectedSourceIds.length > 0,
                  targetRecommendationAvailable:
                    targetConfiguration.reasoningEffortMode === "auto",
                  verifiedMemoryEmpty,
                })
              : null;
          if (trivialFastPathReason) {
            await appendWorkspaceChatEvent("agent.action", {
              phase: "optimizer_fast_path",
              decision: "no_change",
              decisionSource: "server_trivial_input",
              reason: trivialFastPathReason,
              turn: context.turn,
              promptCharacters: prompt.text.length,
              summary:
                "Input sederhana; prompt asli diteruskan tanpa panggilan optimizer.",
            });
            return workspaceChatPlannerActionToAgentDecision({
              action: "no_change",
              summary: "Prompt sederhana sudah siap digunakan.",
              reason:
                "The server fast path keeps this complete trivial prompt unchanged.",
            });
          }
          const optimizerSystemMessage = buildWorkspaceOptimizerSystemMessage({
            hasSelectedSources: selectedSourceIds.length > 0,
            compareTask: workspaceChatNeedsCompareSkill(prompt.text),
            provider: optimizerProvider,
            stage: "decision",
          });
          let budgetedPrompt: Awaited<
            ReturnType<typeof buildBudgetedWorkspaceChatPrompt>
          >;
          try {
            budgetedPrompt = await buildBudgetedWorkspaceChatPrompt({
              countInputTokens:
                optimizerProvider === "vllm_local"
                  ? (vllmWorkspaceChatTokenCounter(process.env) ?? undefined)
                  : undefined,
              prompt: promptInput,
              priorToolResults: context.priorToolResults,
              priorToolNames: context.priorToolNames,
              systemMessage: optimizerSystemMessage,
              model: optimizerModel,
              requestedOutputTokens: inlineRewrite
                ? workspaceChatGenerationPolicy.maxRewriteOutputTokens
                : workspaceChatGenerationPolicy.maxOutputTokens,
              limits: workspaceChatProviderLimits,
            });
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !==
                "WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED" ||
              optimizerProvider !== "vllm_local" ||
              process.env.PROMPTLAB_VLLM_CHUNKING !== "1" ||
              selectedSourceIds.length !== 0 ||
              targetConfiguration.reasoningEffortMode === "auto" ||
              !verifiedMemoryEmpty
            )
              throw error;

            const originalDecision = () =>
              workspaceChatPlannerActionToAgentDecision({
                action: "no_change",
                summary: "Prompt asli dipertahankan.",
                reason: "The chunked rewrite could not be verified safely.",
              });
            const chunks = splitWorkspaceChunks(prompt.text, 1000, 400);
            const overflowMode =
              process.env.PROMPTLAB_VLLM_OVERFLOW_MODE === "extract"
                ? "extract"
                : "rewrite";
            if (chunks.length > (overflowMode === "extract" ? 200 : 24))
              return originalDecision();
            const configuredConcurrency = Number(
              process.env.PROMPTLAB_VLLM_CHUNK_CONCURRENCY || "2",
            );
            await appendWorkspaceChatEvent("agent.action", {
              phase: "chunk_optimization",
              decision: "started",
              chunkCount: chunks.length,
              summary:
                "Optimizer memeriksa bagian prompt dengan batas paralel.",
            });
            const callChunk = async (
              system: string,
              user: string,
              output: number,
            ) => {
              const messages = [
                { role: "system" as const, content: system },
                { role: "user" as const, content: user },
              ];
              const estimated =
                estimateCampusPromptTokenUpperBoundFromUtf8Bytes(messages, {
                  model: optimizerModel,
                  max_tokens: output,
                  stream: true,
                  stream_options: { include_usage: true },
                  think: false,
                });
              if (
                output > workspaceChatProviderLimits.qwenOutputTokenBudget ||
                estimated > workspaceChatProviderLimits.qwenInputTokenBudget ||
                estimated +
                  output +
                  workspaceChatProviderLimits.qwenReserveTokens >
                  workspaceChatProviderLimits.qwenContextWindowTokens
              )
                throw new Error(
                  "WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED",
                );
              let number = 0;
              const response = await completeWorkspaceChatDecision({
                optimizerChat,
                provider: optimizerProvider,
                request: {
                  model: optimizerModel,
                  purpose: "optimizer",
                  maxOutputTokens: output,
                  messages,
                },
                signal: context.signal,
                onAttempt: () => {
                  number = ++optimizerCallCount;
                },
                beforeRequest: async () => {
                  await assertWorkspaceSourceManifestCurrentForOptimizerEgress({
                    selectedSourceIds,
                    sourceManifest: workspaceSourceManifest,
                    signal: context.signal,
                    isCurrent: (manifest) =>
                      isWorkspaceSourceManifestCurrent(db, projectId, manifest),
                  });
                },
              });
              const usage = optimizationUsage(
                response.usage.inputTokens,
                response.usage.outputTokens,
                user,
                response.text,
                response.observedAt,
              );
              await storeOptimizationUsage({
                projectId,
                runId,
                attemptId: attempt.id,
                provider: optimizerProvider,
                purpose: "optimizer",
                responseId: response.responseId,
                usage,
                observedAt: response.observedAt,
              });
              await appendWorkspaceChatEvent("usage.snapshot", {
                provider: optimizerProvider,
                purpose: "optimizer",
                responseModel: response.responseModel,
                responseId: response.responseId,
                usage: response.usage,
                modelCall: number,
                stage: "chunk_optimization",
              });
              return response.text;
            };
            try {
              const readResources = async () => {
                const [metrics, host] = await Promise.all([
                  readWorkspaceVllmMetrics(
                    process.env.PROMPTLAB_VLLM_BASE_URL,
                    process.env.PROMPTLAB_VLLM_API_KEY,
                    context.signal,
                  ),
                  readWorkspaceHostMetrics(process.env, context.signal),
                ]);
                return {
                  host,
                  limit: workspaceResourceLimit(
                    metrics,
                    host,
                    Math.min(2, configuredConcurrency),
                  ),
                  metricsAvailable: metrics !== null,
                };
              };
              let resources = await readResources();
              let agentLimit = 1;
              const chooseAgentLimit = async (remaining: number) => {
                agentLimit = 1;
                if (!resources.host || !resources.metricsAvailable) return;
                try {
                  const plan = await callChunk(
                    'You are a resource planner. Choose 1 or 2 concurrent chunk requests. Favor 1 under high load. Return only JSON: {"concurrency":1} or {"concurrency":2}.',
                    JSON.stringify({
                      metrics: resources.host,
                      hardLimit: resources.limit,
                      chunkCount: remaining,
                    }),
                    64,
                  );
                  agentLimit = parseWorkspaceResourceRecommendation(plan);
                } catch (plannerError) {
                  assertRunActive(context.signal);
                  if (
                    plannerError instanceof Error &&
                    plannerError.message.startsWith(
                      "WORKSPACE_SOURCE_MANIFEST_",
                    )
                  )
                    throw plannerError;
                }
              };
              await chooseAgentLimit(chunks.length);
              if (overflowMode === "extract") {
                // Question-driven extraction: each chunk returns only the sentences that
                // answer the final question, with their subject. Chunks run with fixed
                // concurrency 2 and are merged in order.
                const questionSentences = prompt.text
                  .trim()
                  .split(/(?<=[.?!])\s+/u);
                const question =
                  [...questionSentences]
                    .reverse()
                    .find((sentence) => sentence.trim().endsWith("?")) ??
                  questionSentences[questionSentences.length - 1] ??
                  prompt.text;
                const EXTRACT_SYSTEM =
                  "Extract from BAGIAN only the complete sentences that answer PERTANYAAN, copied exactly with their subject (section name, number, or label). Context before and after is only for reading intent; do not copy it. If nothing is relevant, return TIDAK_ADA. Return only the extracted sentences.";
                const extracted = await mapWorkspaceChunks(
                  chunks,
                  2,
                  async (chunk) => {
                    const text = (
                      await callChunk(
                        EXTRACT_SYSTEM,
                        `PERTANYAAN: ${question}\n\nKonteks sebelum:\n${chunk.before}\n\nBAGIAN:\n${chunk.text}\n\nKonteks sesudah:\n${chunk.after}`,
                        200,
                      )
                    ).trim();
                    return text && !text.includes("TIDAK_ADA") ? text : "";
                  },
                );
                const merged = extracted.filter(Boolean).join("\n");
                const extractedCandidate = `Konteks dari dokumen:\n${merged}\n\nPertanyaan: ${question}`;
                if (!merged || extractedCandidate.length >= prompt.text.length)
                  return originalDecision();
                await appendWorkspaceChatEvent("agent.action", {
                  phase: "chunk_optimization",
                  decision: "accepted",
                  chunkCount: chunks.length,
                  overflowMode: "extract",
                  summary: "Bagian prompt diekstrak berdasarkan pertanyaan.",
                });
                return workspaceChatPlannerActionToAgentDecision(
                  {
                    action: "rewrite",
                    summary: "Prompt panjang diekstrak per bagian.",
                    changeSummary:
                      "Hanya kalimat yang menjawab pertanyaan yang dipertahankan.",
                    riskSummary: "Bagian yang tidak relevan dibuang.",
                    strategy: "chunk",
                  },
                  extractedCandidate,
                );
              }
              const rewriteChunk = async (chunk: (typeof chunks)[number]) => {
                if (!canAttemptWorkspacePromptRewrite(chunk.text))
                  return chunk.text;
                const system =
                  "Rewrite only the CORE text to be shorter by removing repeated wording. Keep at least one copy of every distinct fact, background detail, instruction, condition, number, and relationship, even when it seems irrelevant. Never delete all copies of a fact. Keep each task and requirement sentence verbatim. CONTEXT is only for interpretation: do not copy it. Return only the complete rewritten CORE without commentary. If unsure return the CORE unchanged.";
                const candidate = (
                  await callChunk(
                    system,
                    JSON.stringify({
                      before: chunk.before,
                      core: chunk.text,
                      after: chunk.after,
                    }),
                    768,
                  )
                ).trim();
                const selected = selectWorkspacePromptRewrite(
                  chunk.text,
                  candidate,
                );
                if (
                  !selected.accepted ||
                  selected.noChange ||
                  candidate.length >= chunk.text.trim().length
                )
                  return chunk.text;
                const review = await callChunk(
                  'Compare original and candidate. Repeated identical background sentences may be reduced to one copy if no instruction requires their repetition. Accept if every distinct task, fact, condition, negation, number, and relationship is preserved. Reject if any is missing or changed. Return only JSON: {"verdict":"accept"} or {"verdict":"reject"}.',
                  JSON.stringify({
                    original: chunk.text,
                    candidate,
                    before: chunk.before,
                    after: chunk.after,
                  }),
                  128,
                );
                if (
                  parseWorkspaceChatRewriteReview(review).verdict !== "accept"
                )
                  return chunk.text;
                const leading = chunk.text.match(/^\s*/u)?.[0] ?? "";
                const trailing = chunk.text.match(/\s*$/u)?.[0] ?? "";
                return leading + candidate + trailing;
              };
              const rewritten: string[] = [];
              for (let index = 0; index < chunks.length;) {
                if (index > 0) {
                  const previousLimit = resources.limit;
                  resources = await readResources();
                  if (previousLimit !== resources.limit)
                    await chooseAgentLimit(chunks.length - index);
                }
                const concurrency = Math.min(agentLimit, resources.limit);
                const batch = chunks.slice(index, index + concurrency);
                await appendWorkspaceChatEvent("agent.action", {
                  phase: "resource_planner",
                  decision: "schedule",
                  concurrency,
                  agentRecommendation: agentLimit,
                  resourceLimit: resources.limit,
                  hostMetrics: resources.host,
                  metricsAvailable: resources.metricsAvailable,
                  hostMetricsAvailable: resources.host !== null,
                  remainingChunks: chunks.length - index,
                  summary: `Planner menjalankan ${concurrency} bagian bersamaan.`,
                });
                rewritten.push(
                  ...(await mapWorkspaceChunks(
                    batch,
                    concurrency,
                    rewriteChunk,
                  )),
                );
                index += batch.length;
              }
              const candidate = rewritten.join("");
              const selected = selectWorkspacePromptRewrite(
                prompt.text,
                candidate,
              );
              if (
                !selected.accepted ||
                selected.noChange ||
                candidate.length >= prompt.text.length
              )
                return originalDecision();
              await appendWorkspaceChatEvent("agent.action", {
                phase: "chunk_optimization",
                decision: "accepted",
                chunkCount: chunks.length,
                summary: "Bagian prompt diperiksa dan digabung kembali.",
              });
              return workspaceChatPlannerActionToAgentDecision(
                {
                  action: "rewrite",
                  summary: "Prompt panjang dioptimalkan per bagian.",
                  changeSummary:
                    "Mengurangi pengulangan pada bagian yang lolos pemeriksaan.",
                  riskSummary: "Setiap bagian dan hasil gabungan diperiksa.",
                  strategy: "chunk",
                },
                selected.prompt,
              );
            } catch (chunkError) {
              assertRunActive(context.signal);
              if (
                chunkError instanceof Error &&
                chunkError.message.startsWith("WORKSPACE_SOURCE_MANIFEST_")
              )
                throw chunkError;
              return originalDecision();
            }
          }
          const requestText = budgetedPrompt.requestText;
          const callNumber = optimizerCallCount + 1;
          await appendWorkspaceChatEvent("agent.action", {
            phase:
              optimizerProvider === "campus_gateway"
                ? "senopati_decision"
                : "optimizer_decision",
            summary:
              optimizerProvider === "campus_gateway"
                ? "Senopati memilih langkah optimasi berikutnya."
                : "Optimizer memilih langkah berikutnya.",
            provider: optimizerProvider,
            purpose: "optimizer",
            model: optimizerModel,
            modelCall: callNumber,
            turn: context.turn,
            analysisInput: {
              inlineRewrite,
              requestCharacters: requestText.length,
              requestBytes: budgetedPrompt.requestBodyBytes,
              requestFingerprint: sha256Text(requestText),
              promptCharacters: prompt.text.length,
              selectedSourceCount: selectedSourceIds.length,
              sourceSelectionRef,
              retrievalStrategy: requestedRetrievalStrategy,
              targetAvailable: targetConfiguration !== null,
              targetModel: workspaceTargetRuntime?.resolvedModel ?? null,
              priorToolResults: context.priorToolSummaries,
              priorToolResultBytes: budgetedPrompt.priorToolResultBytes,
              compactedToolResultCount: budgetedPrompt.compactedToolResultCount,
              estimatedInputTokenUpperBound:
                budgetedPrompt.estimatedInputTokenUpperBound,
              inputTokenBudget: budgetedPrompt.inputTokenBudget,
              outputTokenBudget: budgetedPrompt.outputTokenBudget,
              contextWindowTokenBudget:
                workspaceChatProviderLimits.qwenContextWindowTokens,
              reserveTokenBudget: workspaceChatProviderLimits.qwenReserveTokens,
              tokenEstimateMethod: budgetedPrompt.tokenEstimateMethod,
            },
          });
          const started = performance.now();
          let providerTelemetry: Record<string, unknown> | null = null;
          let response: Awaited<
            ReturnType<typeof optimizerChat.completeStreaming>
          >;
          // Guided decoding for vLLM only. The production parser still validates.
          const plannerJsonSchema = plannerActionJsonSchema({
            allowedTools: availableTools,
            targetRecommendationAvailable:
              targetConfiguration.reasoningEffortMode === "auto",
            inlineRewrite,
            allowedChunkIds: [...allowedChunkIds],
          });
          const callPlanner = (userText: string) =>
            completeWorkspaceChatDecision({
              optimizerChat,
              provider: optimizerProvider,
              request: {
                model: optimizerModel,
                purpose: "optimizer",
                maxOutputTokens: budgetedPrompt.outputTokenBudget,
                ...(optimizerProvider === "vllm_local"
                  ? { temperature: 0, jsonSchema: plannerJsonSchema }
                  : {}),
                messages: [
                  {
                    role: "system",
                    content: optimizerSystemMessage,
                  },
                  { role: "user", content: userText },
                ],
              },
              signal: context.signal,
              onAttempt: () => {
                optimizerCallCount = callNumber;
              },
              onRequestStart: () => {
                activeRemoteRequest = {
                  provider: optimizerProvider,
                  stage: "workspace_chat_decision",
                };
              },
              onTelemetry: (event) => {
                if (optimizerProvider === "campus_gateway") {
                  providerTelemetry = summarizeCampusRequestTelemetry(event);
                }
              },
              beforeRequest: async () => {
                await assertWorkspaceSourceManifestCurrentForOptimizerEgress({
                  selectedSourceIds,
                  sourceManifest: workspaceSourceManifest,
                  signal: context.signal,
                  isCurrent: (manifest) =>
                    isWorkspaceSourceManifestCurrent(db, projectId, manifest),
                });
              },
            });
          try {
            response = await callPlanner(requestText);
          } catch (error) {
            activeRemoteRequest = null;
            await appendWorkspaceProviderFailureTelemetry({
              stage: "workspace_chat_decision",
              modelCall: callNumber,
              turn: context.turn,
              telemetry: providerTelemetry,
            });
            throw error;
          }
          activeRemoteRequest = null;
          latestOptimizerResponse = {
            responseModel: response.responseModel,
            responseId: response.responseId,
          };
          const usage = optimizationUsage(
            response.usage.inputTokens,
            response.usage.outputTokens,
            requestText,
            response.text,
            response.observedAt,
          );
          await storeOptimizationUsage({
            projectId,
            runId,
            attemptId: attempt.id,
            provider: optimizerProvider,
            purpose: "optimizer",
            responseId: response.responseId,
            usage,
            observedAt: response.observedAt,
          });
          await appendWorkspaceChatEvent("usage.snapshot", {
            provider: optimizerProvider,
            purpose: "optimizer",
            responseModel: response.responseModel,
            responseId: response.responseId,
            elapsedMs: Math.round(performance.now() - started),
            usage: response.usage,
            modelCall: callNumber,
            providerTelemetry,
          });
          const parsePlannerAction = (text: string) =>
            parseWorkspaceChatPlannerAction(text, {
              allowedTools: availableTools,
              inlineRewrite,
              targetRecommendationAvailable:
                targetConfiguration.reasoningEffortMode === "auto",
            });
          let action: ReturnType<typeof parsePlannerAction>;
          try {
            action = parsePlannerAction(response.text);
          } catch (error) {
            // One bounded retry for a format-only failure. The second failure
            // propagates as before. The retried call is traced, not hidden.
            if (
              !(error instanceof Error) ||
              error.message !== "WORKSPACE_CHAT_OUTPUT_INVALID"
            ) {
              throw error;
            }
            await appendWorkspaceChatEvent("agent.action", {
              turn: context.turn,
              phase: "optimization_decision",
              decision: "retry_invalid_format",
              reason: workspaceChatOutputIssue(error),
              detail: workspaceChatOutputDetail(error),
              model: optimizerModel,
              summary:
                "Keputusan optimizer tidak sesuai format; meminta ulang satu kali.",
            });
            response = await callPlanner(
              `${requestText}

${plannerRetryInstruction(workspaceChatOutputIssue(error), Boolean(inlineRewrite))}`,
            );
            latestOptimizerResponse = {
              responseModel: response.responseModel,
              responseId: response.responseId,
            };
            action = parsePlannerAction(response.text);
          }
          if (
            action.action === "rewrite" &&
            graphRetrievalRequired &&
            graphEvidenceState.current === null
          ) {
            throw new AgentInterfaceError("INVALID_AGENT_DECISION");
          }
          if (targetConfiguration.reasoningEffortMode === "auto") {
            workspaceTargetEffortRecommendation =
              "targetRecommendation" in action
                ? (action.targetRecommendation ?? null)
                : null;
          }
          let decision: ReturnType<
            typeof workspaceChatPlannerActionToAgentDecision
          >;
          const rewriteReviewSetting =
            process.env.PROMPTLAB_WORKSPACE_REWRITE_REVIEW?.trim();
          const shouldReviewRewrite =
            rewriteReviewSetting === "1" ||
            (rewriteReviewSetting !== "0" && /qwen/iu.test(optimizerModel));
          const reviewRewriteCandidate = async (candidate: string) => {
            const initial = selectWorkspacePromptRewrite(
              prompt.text,
              candidate,
            );
            const original = selectWorkspacePromptRewrite(
              prompt.text,
              prompt.text,
            );
            const fallbackToOriginal = async (reason: string) => {
              await appendWorkspaceChatEvent("agent.action", {
                phase: "rewrite_review",
                decision: "fallback_original",
                reason,
                summary:
                  "Prompt asli dipakai karena pemeriksaan rewrite tidak menyetujui kandidat Qwen.",
              });
              return original;
            };

            if (!initial.accepted || initial.noChange) return initial;
            if (!shouldReviewRewrite) return initial;
            const reviewCandidate = initial.prompt;
            if (reviewCandidate.length >= prompt.text.length) {
              return fallbackToOriginal("candidate_not_shorter");
            }

            let reviewResponse: Awaited<
              ReturnType<typeof optimizerChat.completeStreaming>
            >;
            const reviewCallNumber = optimizerCallCount + 1;
            const reviewSystemMessage = buildWorkspaceOptimizerSystemMessage({
              hasSelectedSources: selectedSourceIds.length > 0,
              compareTask: workspaceChatNeedsCompareSkill(prompt.text),
              provider: optimizerProvider,
              stage: "review",
            });
            let budgetedReview: Awaited<
              ReturnType<typeof buildBudgetedWorkspaceChatRewriteReviewPrompt>
            >;
            try {
              budgetedReview =
                await buildBudgetedWorkspaceChatRewriteReviewPrompt({
                  countInputTokens:
                    optimizerProvider === "vllm_local"
                      ? (vllmWorkspaceChatTokenCounter(process.env) ??
                        undefined)
                      : undefined,
                  originalPrompt: prompt.text,
                  candidatePrompt: reviewCandidate,
                  systemMessage: reviewSystemMessage,
                  model: optimizerModel,
                  requestedOutputTokens: 512,
                  limits: workspaceChatProviderLimits,
                });
            } catch (error) {
              if (
                !(error instanceof Error) ||
                error.message !==
                  "WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED"
              ) {
                throw error;
              }
              return fallbackToOriginal("review_context_budget_exceeded");
            }
            await appendWorkspaceChatEvent("agent.action", {
              phase: "rewrite_review",
              decision: "started",
              provider: optimizerProvider,
              purpose: "optimizer",
              model: optimizerModel,
              modelCall: reviewCallNumber,
              turn: context.turn,
              analysisInput: {
                requestCharacters: budgetedReview.requestText.length,
                requestBytes: budgetedReview.requestBodyBytes,
                requestFingerprint: sha256Text(budgetedReview.requestText),
                originalPromptCharacters: prompt.text.length,
                candidatePromptCharacters: reviewCandidate.length,
                estimatedInputTokenUpperBound:
                  budgetedReview.estimatedInputTokenUpperBound,
                inputTokenBudget: budgetedReview.inputTokenBudget,
                outputTokenBudget: budgetedReview.outputTokenBudget,
                contextWindowTokenBudget:
                  workspaceChatProviderLimits.qwenContextWindowTokens,
                reserveTokenBudget:
                  workspaceChatProviderLimits.qwenReserveTokens,
                tokenEstimateMethod: budgetedReview.tokenEstimateMethod,
              },
            });
            const reviewStarted = performance.now();
            let reviewTelemetry: Record<string, unknown> | null = null;
            try {
              reviewResponse = await completeWorkspaceChatDecision({
                optimizerChat,
                provider: optimizerProvider,
                request: {
                  model: optimizerModel,
                  purpose: "optimizer",
                  maxOutputTokens: budgetedReview.outputTokenBudget,
                  messages: [
                    { role: "system", content: reviewSystemMessage },
                    { role: "user", content: budgetedReview.requestText },
                  ],
                },
                signal: context.signal,
                onAttempt: () => {
                  optimizerCallCount = reviewCallNumber;
                },
                onRequestStart: () => {
                  activeRemoteRequest = {
                    provider: optimizerProvider,
                    stage: "workspace_chat_rewrite_review",
                  };
                },
                onTelemetry: (event) => {
                  if (optimizerProvider === "campus_gateway") {
                    reviewTelemetry = summarizeCampusRequestTelemetry(event);
                  }
                },
                beforeRequest: async () => {
                  await assertWorkspaceSourceManifestCurrentForOptimizerEgress({
                    selectedSourceIds,
                    sourceManifest: workspaceSourceManifest,
                    signal: context.signal,
                    isCurrent: (manifest) =>
                      isWorkspaceSourceManifestCurrent(db, projectId, manifest),
                  });
                },
              });
            } catch (error) {
              activeRemoteRequest = null;
              await appendWorkspaceProviderFailureTelemetry({
                stage: "workspace_chat_rewrite_review",
                modelCall: reviewCallNumber,
                turn: context.turn,
                telemetry: reviewTelemetry,
              });
              assertRunActive(context.signal);
              if (
                error instanceof Error &&
                error.message.startsWith("WORKSPACE_SOURCE_MANIFEST_")
              ) {
                throw error;
              }
              return fallbackToOriginal("review_request_failed");
            }
            activeRemoteRequest = null;
            latestOptimizerResponse = {
              responseModel: reviewResponse.responseModel,
              responseId: reviewResponse.responseId,
            };
            const reviewUsage = optimizationUsage(
              reviewResponse.usage.inputTokens,
              reviewResponse.usage.outputTokens,
              budgetedReview.requestText,
              reviewResponse.text,
              reviewResponse.observedAt,
            );
            await storeOptimizationUsage({
              projectId,
              runId,
              attemptId: attempt.id,
              provider: optimizerProvider,
              purpose: "optimizer",
              responseId: reviewResponse.responseId,
              usage: reviewUsage,
              observedAt: reviewResponse.observedAt,
            });
            await appendWorkspaceChatEvent("usage.snapshot", {
              provider: optimizerProvider,
              purpose: "optimizer",
              responseModel: reviewResponse.responseModel,
              responseId: reviewResponse.responseId,
              elapsedMs: Math.round(performance.now() - reviewStarted),
              usage: reviewResponse.usage,
              modelCall: reviewCallNumber,
              providerTelemetry: reviewTelemetry,
            });

            let reviewedSelection: ReturnType<
              typeof selectWorkspacePromptRewrite
            >;
            try {
              const review = parseWorkspaceChatRewriteReview(
                reviewResponse.text,
              );
              if (review.verdict === "accept") {
                reviewedSelection = initial;
              } else {
                return fallbackToOriginal("review_rejected_candidate");
              }
            } catch {
              return fallbackToOriginal("review_output_invalid");
            }

            if (
              !reviewedSelection.accepted ||
              reviewedSelection.noChange ||
              reviewedSelection.prompt.length >= prompt.text.length
            ) {
              return fallbackToOriginal("reviewed_candidate_failed_validation");
            }
            await appendWorkspaceChatEvent("agent.action", {
              phase: "rewrite_review",
              decision: "accepted",
              summary:
                "Pemeriksa menerima rewrite Qwen dan validator kode mengonfirmasi semua invariannya.",
            });
            return reviewedSelection;
          };
          if (action.action === "rewrite" && action.rewrittenPrompt) {
            let rewriteSelection = await reviewRewriteCandidate(
              action.rewrittenPrompt,
            );
            if (
              !rewriteSelection.accepted &&
              process.env.PROMPTLAB_VLLM_PRUNE_FALLBACK === "1"
            ) {
              const pruned = selectWorkspacePromptRewrite(
                prompt.text,
                pruneWorkspacePromptSentences(prompt.text),
              );
              if (
                pruned.accepted &&
                !pruned.noChange &&
                pruned.prompt.length < prompt.text.length
              ) {
                await appendWorkspaceChatEvent("agent.action", {
                  phase: "rewrite_validation",
                  decision: "deterministic_prune",
                  summary:
                    "Rewrite model ditolak; kalimat duplikat dan kalimat tanpa soal, angka, atau syarat dibuang secara deterministik.",
                });
                rewriteSelection = pruned;
              }
            }
            if (!rewriteSelection.accepted) {
              await appendWorkspaceChatEvent("agent.action", {
                phase: "rewrite_validation",
                decision: "fallback_original",
                summary:
                  "Prompt asli dipakai karena rewrite tidak mempertahankan semua permintaan atau syarat yang dilindungi.",
              });
            }
            decision =
              !rewriteSelection.accepted || rewriteSelection.noChange
                ? workspaceChatPlannerActionToAgentDecision({
                    action: "no_change",
                    summary: action.summary,
                    reason: rewriteSelection.accepted
                      ? "The original prompt remains the selected prompt."
                      : "The rewrite changed or omitted protected request content, so the original prompt remains selected.",
                    ...(action.targetRecommendation
                      ? {
                          targetRecommendation: action.targetRecommendation,
                        }
                      : {}),
                  })
                : workspaceChatPlannerActionToAgentDecision(
                    action,
                    rewriteSelection.prompt,
                  );
          } else if (
            action.action === "rewrite" &&
            canAttemptWorkspacePromptRewrite(prompt.text)
          ) {
            const rewriteSystemMessage = buildWorkspaceOptimizerSystemMessage({
              hasSelectedSources: selectedSourceIds.length > 0,
              compareTask: workspaceChatNeedsCompareSkill(prompt.text),
              provider: optimizerProvider,
              stage: "rewrite",
            });
            const budgetedRewrite =
              await buildBudgetedWorkspaceChatRewritePrompt({
                countInputTokens:
                  optimizerProvider === "vllm_local"
                    ? (vllmWorkspaceChatTokenCounter(process.env) ?? undefined)
                    : undefined,
                prompt: {
                  originalPrompt: prompt.text,
                  action,
                  turn: context.turn,
                  sourceSelectionRef,
                },
                priorToolResults: context.priorToolResults,
                priorToolNames: context.priorToolNames,
                systemMessage: rewriteSystemMessage,
                model: optimizerModel,
                requestedOutputTokens:
                  workspaceChatGenerationPolicy.maxRewriteOutputTokens,
                limits: workspaceChatProviderLimits,
              });
            const rewriteCallNumber = optimizerCallCount + 1;
            await appendWorkspaceChatEvent("agent.action", {
              phase:
                optimizerProvider === "campus_gateway"
                  ? "senopati_rewrite"
                  : "optimizer_rewrite",
              summary:
                optimizerProvider === "campus_gateway"
                  ? "Senopati menyusun teks prompt pengganti."
                  : "Optimizer menyusun teks prompt pengganti.",
              provider: optimizerProvider,
              purpose: "optimizer",
              model: optimizerModel,
              modelCall: rewriteCallNumber,
              turn: context.turn,
              analysisInput: {
                requestCharacters: budgetedRewrite.requestText.length,
                requestBytes: budgetedRewrite.requestBodyBytes,
                requestFingerprint: sha256Text(budgetedRewrite.requestText),
                promptCharacters: prompt.text.length,
                selectedSourceCount: selectedSourceIds.length,
                sourceSelectionRef,
                priorToolResults: context.priorToolSummaries,
                priorToolResultBytes: budgetedRewrite.priorToolResultBytes,
                compactedToolResultCount:
                  budgetedRewrite.compactedToolResultCount,
                estimatedInputTokenUpperBound:
                  budgetedRewrite.estimatedInputTokenUpperBound,
                inputTokenBudget: budgetedRewrite.inputTokenBudget,
                outputTokenBudget: budgetedRewrite.outputTokenBudget,
                contextWindowTokenBudget:
                  workspaceChatProviderLimits.qwenContextWindowTokens,
                reserveTokenBudget:
                  workspaceChatProviderLimits.qwenReserveTokens,
                tokenEstimateMethod: budgetedRewrite.tokenEstimateMethod,
              },
            });
            const rewriteStarted = performance.now();
            let rewriteTelemetry: Record<string, unknown> | null = null;
            let rewriteResponse: Awaited<
              ReturnType<typeof optimizerChat.completeStreaming>
            >;
            try {
              rewriteResponse = await completeWorkspaceChatDecision({
                optimizerChat,
                provider: optimizerProvider,
                request: {
                  model: optimizerModel,
                  purpose: "optimizer",
                  maxOutputTokens: budgetedRewrite.outputTokenBudget,
                  messages: [
                    { role: "system", content: rewriteSystemMessage },
                    { role: "user", content: budgetedRewrite.requestText },
                  ],
                },
                signal: context.signal,
                onAttempt: () => {
                  optimizerCallCount = rewriteCallNumber;
                },
                onRequestStart: () => {
                  activeRemoteRequest = {
                    provider: optimizerProvider,
                    stage: "workspace_chat_rewrite",
                  };
                },
                onTelemetry: (event) => {
                  if (optimizerProvider === "campus_gateway") {
                    rewriteTelemetry = summarizeCampusRequestTelemetry(event);
                  }
                },
                beforeRequest: async () => {
                  await assertWorkspaceSourceManifestCurrentForOptimizerEgress({
                    selectedSourceIds,
                    sourceManifest: workspaceSourceManifest,
                    signal: context.signal,
                    isCurrent: (manifest) =>
                      isWorkspaceSourceManifestCurrent(db, projectId, manifest),
                  });
                },
              });
            } catch (error) {
              activeRemoteRequest = null;
              await appendWorkspaceProviderFailureTelemetry({
                stage: "workspace_chat_rewrite",
                modelCall: rewriteCallNumber,
                turn: context.turn,
                telemetry: rewriteTelemetry,
              });
              throw error;
            }
            activeRemoteRequest = null;
            latestOptimizerResponse = {
              responseModel: rewriteResponse.responseModel,
              responseId: rewriteResponse.responseId,
            };
            const rewriteUsage = optimizationUsage(
              rewriteResponse.usage.inputTokens,
              rewriteResponse.usage.outputTokens,
              budgetedRewrite.requestText,
              rewriteResponse.text,
              rewriteResponse.observedAt,
            );
            await storeOptimizationUsage({
              projectId,
              runId,
              attemptId: attempt.id,
              provider: optimizerProvider,
              purpose: "optimizer",
              responseId: rewriteResponse.responseId,
              usage: rewriteUsage,
              observedAt: rewriteResponse.observedAt,
            });
            await appendWorkspaceChatEvent("usage.snapshot", {
              provider: optimizerProvider,
              purpose: "optimizer",
              responseModel: rewriteResponse.responseModel,
              responseId: rewriteResponse.responseId,
              elapsedMs: Math.round(performance.now() - rewriteStarted),
              usage: rewriteResponse.usage,
              modelCall: rewriteCallNumber,
              providerTelemetry: rewriteTelemetry,
            });
            const rewrittenPrompt = rewriteResponse.text.trim();
            let rewriteSelection =
              await reviewRewriteCandidate(rewrittenPrompt);
            if (
              !rewriteSelection.accepted &&
              process.env.PROMPTLAB_VLLM_PRUNE_FALLBACK === "1"
            ) {
              const pruned = selectWorkspacePromptRewrite(
                prompt.text,
                pruneWorkspacePromptSentences(prompt.text),
              );
              if (
                pruned.accepted &&
                !pruned.noChange &&
                pruned.prompt.length < prompt.text.length
              ) {
                await appendWorkspaceChatEvent("agent.action", {
                  phase: "rewrite_validation",
                  decision: "deterministic_prune",
                  summary:
                    "Rewrite model ditolak; kalimat duplikat dan kalimat tanpa soal, angka, atau syarat dibuang secara deterministik.",
                });
                rewriteSelection = pruned;
              }
            }
            if (!rewriteSelection.accepted) {
              await appendWorkspaceChatEvent("agent.action", {
                phase: "rewrite_validation",
                decision: "fallback_original",
                summary:
                  "Prompt asli dipakai karena rewrite tidak mempertahankan semua permintaan atau syarat yang dilindungi.",
              });
            }
            decision =
              !rewriteSelection.accepted || rewriteSelection.noChange
                ? workspaceChatPlannerActionToAgentDecision({
                    action: "no_change",
                    summary: action.summary,
                    reason: rewriteSelection.accepted
                      ? "The original prompt remains the selected prompt."
                      : "The rewrite changed or omitted protected request content, so the original prompt remains selected.",
                    ...(action.targetRecommendation
                      ? { targetRecommendation: action.targetRecommendation }
                      : {}),
                  })
                : workspaceChatPlannerActionToAgentDecision(
                    action,
                    rewriteSelection.prompt,
                  );
          } else if (action.action === "rewrite") {
            await appendWorkspaceChatEvent("agent.action", {
              phase: "rewrite_validation",
              decision: "fallback_original",
              summary:
                "Prompt asli dipakai karena sistem tidak dapat mengenali permintaan untuk menjaga rewrite tetap setara.",
            });
            decision = workspaceChatPlannerActionToAgentDecision({
              action: "no_change",
              summary: action.summary,
              reason:
                "The original prompt remains selected because the request could not be safely anchored for rewriting.",
              ...(action.targetRecommendation
                ? { targetRecommendation: action.targetRecommendation }
                : {}),
            });
          } else {
            decision = workspaceChatPlannerActionToAgentDecision(action);
          }
          const optimizerCandidate = decision.candidate;
          if (
            optimizerCandidate &&
            optimizerCandidate.text.trim() !== prompt.text.trim()
          ) {
            persistedCandidateHashes.add(sha256Text(optimizerCandidate.text));
            await appendWorkspaceChatEvent("candidate.proposed", {
              turn: context.turn,
              candidate: optimizerCandidate,
              summary: optimizerCandidate.changeSummary,
              automaticExecution: true,
              targetPromptHash: sha256Text(optimizerCandidate.text),
            });
          } else if (decision.noChangeRecommended) {
            await appendWorkspaceChatEvent("agent.action", {
              phase: "optimization_decision",
              decision: "no_change",
              summary:
                optimizerProvider === "campus_gateway"
                  ? `Senopati tidak menerapkan rewrite; prompt asli akan dikirim ke ${targetLabel(workspaceTargetProvider)}.`
                  : `Optimizer tidak menerapkan rewrite; prompt asli akan dikirim ke ${targetLabel(workspaceTargetProvider)}.`,
              provider: optimizerProvider,
              purpose: "optimizer",
              model: optimizerModel,
              targetPromptHash: sha256Text(prompt.text),
              targetPromptCharacters: prompt.text.length,
            });
          }
          if (
            typeof decision === "object" &&
            decision !== null &&
            "toolCalls" in decision &&
            Array.isArray(decision.toolCalls)
          ) {
            const allowedToolNames = new Set([
              ...availableTools,
              ...(targetConfiguration ? ["call_codex_target"] : []),
            ]);
            if (
              decision.toolCalls.some(
                (toolCall) =>
                  !toolCall ||
                  typeof toolCall !== "object" ||
                  !("name" in toolCall) ||
                  typeof toolCall.name !== "string" ||
                  !allowedToolNames.has(toolCall.name),
              )
            ) {
              throw new AgentInterfaceError("INVALID_TOOL_CALL");
            }
          }
          return decision;
        },
      });
      assertRunActive(statusWatcher.signal);
      if (agentResult.status === "budget_exhausted") {
        throw new Error("WORKSPACE_CHAT_BUDGET_EXHAUSTED");
      }
      const clarification =
        agentResult.status === "clarification_required"
          ? (agentResult.clarification ?? null)
          : null;
      const answer = clarification
        ? [
            clarification.question,
            clarification.choices.length
              ? `Pilihan: ${clarification.choices.join(" / ")}`
              : null,
            clarification.publicContext,
          ]
            .filter((part): part is string => Boolean(part))
            .join("\n\n")
        : agentResult.finalText;
      if (!answer) throw new Error("WORKSPACE_CHAT_ANSWER_MISSING");
      const hasNoOpCandidate =
        agentResult.candidate?.text.trim() === prompt.text.trim();
      const recommendation = hasNoOpCandidate ? null : agentResult.candidate;
      const noChangeRecommended =
        agentResult.noChangeRecommended || hasNoOpCandidate;
      if (!clarification && !recommendation && !noChangeRecommended) {
        throw new Error("WORKSPACE_CHAT_OPTIMIZATION_MISSING");
      }
      if (!clarification && codexTargetCallCount !== 1) {
        throw new Error("WORKSPACE_CHAT_TARGET_CALL_MISSING");
      }
      const executedPrompt = recommendation?.text ?? prompt.text;
      if (
        !clarification &&
        recommendation &&
        recommendation.text !== executedPrompt
      ) {
        throw new Error("WORKSPACE_CHAT_TARGET_PROMPT_BINDING_INVALID");
      }
      const outcome = clarification
        ? "clarification_required"
        : noChangeRecommended
          ? "no_change_recommended"
          : "optimized_prompt_executed";
      const finalGraphEvidence =
        graphEvidenceState.target ?? graphEvidenceState.current;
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
                responseModel: latestOptimizerResponse?.responseModel ?? null,
                providerResponseId: latestOptimizerResponse?.responseId ?? null,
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
                  latestOptimizerResponse?.responseModel ?? run.requestedModel,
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
                  outcome,
                  retrievalStrategy: requestedRetrievalStrategy,
                  effectiveRetrievalStrategy:
                    latestTargetInputArtifact?.strategyUsed ??
                    effectiveRetrievalStrategy,
                  retrievalReason:
                    latestTargetInputArtifact?.retrievalReason ??
                    retrievalRouteReason ??
                    (selectedSourceIds.length ? null : "no_sources_selected"),
                  sourceIds: selectedSourceIds,
                  graphSnapshotId:
                    finalGraphEvidence?.snapshotId ??
                    (requestedRetrievalStrategy === "graph"
                      ? graphSnapshotId
                      : null),
                  graphEvidenceStatus:
                    effectiveRetrievalStrategy === "graph"
                      ? !finalGraphEvidence
                        ? "retrieval_not_run"
                        : finalGraphEvidence.evidence.length
                          ? "evidence_included"
                          : "no_evidence_found"
                      : "not_requested",
                  graphEvidence: finalGraphEvidence?.evidence ?? [],
                  graphTraceIds: finalGraphEvidence?.traceIds ?? [],
                  trace: compactTrace(workspaceChatTraceSteps),
                  retrievalEvidenceStatus: latestTargetEvidenceStatus,
                  retrievalEvidence: latestTargetEvidence,
                  retrievalTraceIds: latestTargetTraceIds,
                  targetContextHash: latestTargetContextHash,
                  ...(latestTargetInputArtifact
                    ? { targetInputArtifact: latestTargetInputArtifact }
                    : {}),
                  ...buildWorkspaceChatOptimizationEvidence({
                    clarificationRequired: Boolean(clarification),
                    hasRecommendation: Boolean(recommendation),
                    noChangeRecommended,
                  }),
                  optimizerCandidatePromptHash: recommendation
                    ? sha256Text(recommendation.text)
                    : null,
                  recommendation,
                  clarification,
                  optimizerProvider,
                  optimizerModel,
                  targetModel: targetConfiguration?.requestedModel ?? null,
                  targetPromptHash: latestTargetResponse
                    ? sha256Text(executedPrompt)
                    : null,
                  targetPromptCharacters: latestTargetResponse
                    ? executedPrompt.length
                    : null,
                  targetResponseId: latestTargetResponse?.responseId ?? null,
                  targetResponseHash:
                    latestTargetResponse?.responseHash ?? null,
                  decisionTurns: agentResult.decisionTurnCount,
                  toolCalls: agentResult.toolCallCount,
                  ...workspaceOptimizerCallMetrics(
                    optimizerProvider,
                    optimizerCallCount,
                  ),
                  codexTargetCalls: codexTargetCallCount,
                  ...(latestTargetResponse && workspaceTargetRuntime
                    ? {
                        reasoningEffortSelection:
                          workspaceTargetRuntime.targetSelection.selection
                            .reasoningEffort,
                        reasoningEffort:
                          workspaceTargetRuntime.sentReasoningEffort ?? null,
                        effortResolution:
                          workspaceTargetRuntime.targetSelection
                            .effortResolution,
                      }
                    : {}),
                },
                requestedModel:
                  targetConfiguration?.requestedModel ?? run.requestedModel,
                responseModel:
                  latestTargetResponse?.responseModel ??
                  latestOptimizerResponse?.responseModel ??
                  run.requestedModel,
                responseId:
                  latestTargetResponse?.responseId ??
                  latestOptimizerResponse?.responseId ??
                  null,
                ...(latestTargetResponse && workspaceTargetRuntime
                  ? {
                      reasoningEffortSelection:
                        workspaceTargetRuntime.targetSelection.selection
                          .reasoningEffort,
                      reasoningEffort:
                        workspaceTargetRuntime.sentReasoningEffort ?? null,
                      effortResolution:
                        workspaceTargetRuntime.targetSelection.effortResolution,
                    }
                  : {}),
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
        optimizerProvider,
        ...workspaceOptimizerCallMetrics(optimizerProvider, optimizerCallCount),
        codexTargetCalls: codexTargetCallCount,
        toolCalls: agentResult.toolCallCount,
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
    await (
      workspaceTargetRuntime as Awaited<
        ReturnType<typeof prepareCodexTarget>
      > | null
    )?.session.close();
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
