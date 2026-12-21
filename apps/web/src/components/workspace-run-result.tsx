"use client";

import { Check, ChevronDown, Copy } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { AgentTrace } from "@/components/agent-trace";
import { RunActivityList } from "@/components/run-activity";
import { RunTokenBreakdown } from "@/components/run-token-breakdown";
import { WorkspaceMessage } from "@/components/workspace-message";
import { copyText } from "@/lib/copy-text";
import type { TraceStep } from "@/lib/comparison-metrics";
import { mergeTraceStep, traceStepFromEvent } from "@/lib/run-trace-steps";
import type { RunActivityEvent } from "@/lib/run-activity";
import {
  parseWorkspaceTrace,
  type WorkspaceTraceStep,
} from "@/lib/workspace-run-trace";
import { formatAssistantTextForDisplay } from "@/lib/workspace-message-content";
import {
  progressStep,
  traceProgress,
  type ProgressStep,
} from "@/lib/workspace-progress";
import styles from "./workspace-run-result.module.css";

function OptimizationMark() {
  return (
    <svg
      className={styles.optimizedMark}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <path d="M12 5.5 6 17M12 5.5 18 17M7.5 18h9" />
      <circle cx="12" cy="5" r="2.6" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="18" r="2.6" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="18" r="2.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function PendingDots() {
  return (
    <span className={styles.dots} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

function CopyAnswerButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (await copyText(text)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } else {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      className={styles.copyButton}
      aria-label="Salin jawaban"
      title="Salin jawaban"
      onClick={() => void copy()}
    >
      {copied ? (
        <Check aria-hidden="true" size={15} />
      ) : (
        <Copy aria-hidden="true" size={15} />
      )}
      <span role="status">{copied ? "Tersalin" : "Salin jawaban"}</span>
    </button>
  );
}

const retrievalStrategyLabels: Record<string, string> = {
  graph: "Hubungan antartopik",
  lexical: "Kata kunci",
  hybrid: "Kata kunci dan makna",
  full_context: "Seluruh isi sumber",
  none: "Tanpa pencarian",
  auto: "Otomatis",
};

interface RunEvent extends RunActivityEvent {
  sequence: number;
  eventType: string;
  payload: Record<string, unknown>;
}

interface RunResultSnapshot {
  key: string;
  status: string;
  text: string | null;
  completed: boolean;
  failed: boolean;
  errorCode: string | null;
  connection: "connecting" | "connected" | "reconnecting" | "closed";
  activityEvents: RunEvent[];
  steps: ProgressStep[];
  omitted: number;
  invalidEvent: boolean;
  recommendation: WorkspaceChatRecommendation | null;
  workspaceChatOutcome: string | null;
  optimizationEvidenceStatus: string | null;
  retrievalStrategy: string | null;
  effectiveRetrievalStrategy: string | null;
  retrievalReason: string | null;
  retrievalEvidenceStatus: string | null;
  retrievalEvidence: WorkspaceGraphEvidence[];
  retrievalTraceIds: string[];
  graphSnapshotId: string | null;
  workspaceTrace: WorkspaceTraceStep[];
  traceSteps: TraceStep[];
}

interface WorkspaceChatRecommendation {
  text: string;
  changeSummary: string;
  riskSummary: string;
}

interface WorkspaceGraphEvidence {
  evidenceId: string;
  kind: "graph" | "chunk";
  quote: string;
  documentId: string;
  documentName: string;
  sourcePermission: string;
  sourceRef: string | null;
  documentVersionId: string;
  documentVersion: number;
  sourceChecksum: string;
  chunkId: string | null;
  pageNumber: number | null;
  traceId: string;
}

const terminalStatuses = new Set([
  "succeeded",
  "failed",
  "canceled",
  "interrupted_unknown",
]);

const eventNames = [
  "run.status",
  "run.enqueue",
  "agent.action",
  "agent.finished",
  "tool.started",
  "tool.completed",
  "candidate.proposed",
  "output.delta",
  "usage.snapshot",
  "quota.snapshot",
  "evaluation.result",
  "optimization.clarification.requested",
  "optimization.clarification.answered",
  "optimization.vote",
  "run.completed",
  "run.failed",
];

function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.sequence === "number" &&
    Number.isSafeInteger(event.sequence) &&
    event.sequence > 0 &&
    typeof event.eventType === "string" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    !Array.isArray(event.payload)
  );
}

function statusLabel(status: string, completed: boolean, failed: boolean) {
  if (completed) return "Selesai";
  if (status === "interrupted_unknown") return "Terhenti";
  if (failed || status === "failed") return "Gagal";
  if (status.startsWith("paused_")) return "Perlu tindakan";
  if (status === "queued") return "Menunggu";
  if (status === "running") return "Sedang diproses";
  if (status === "cancel_requested") return "Menghentikan proses";
  if (status === "canceled") return "Dibatalkan";
  return "Memuat";
}

function retrievalReasonLabel(reason: string) {
  switch (reason) {
    case "workspace_target_preflight":
      return "Dokumen diperiksa sebelum jawaban dibuat.";
    case "senopati_skipped_retrieval":
      return "Pertanyaan ini dijawab tanpa mencari dokumen.";
    case "auto_graph_unavailable_at_enqueue":
    case "auto_graph_unavailable_at_worker_preflight":
    case "auto_graph_unavailable_during_retrieval":
      return "Peta hubungan tidak tersedia. Pencarian beralih ke isi dokumen.";
    case "no_sources_selected":
      return "Tidak ada sumber yang dipilih.";
    default:
      return "";
  }
}

const stepStates = {
  start: "Dimulai",
  done: "Selesai",
  failed: "Gagal",
  warning: "Perlu perhatian",
  info: "",
};

function stepLabel(step: ProgressStep) {
  return step.tool && step.state === "warning"
    ? "Tidak tersedia"
    : stepStates[step.state];
}

function isTerminal(status: string) {
  return terminalStatuses.has(status) || status.startsWith("paused_");
}

function parseWorkspaceRetrievalEvidence(
  value: unknown,
  fallbackKind: "graph" | "chunk" = "graph",
): WorkspaceGraphEvidence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return [];
    }
    const evidence = item as Record<string, unknown>;
    if (
      typeof evidence.evidenceId !== "string" ||
      typeof evidence.quote !== "string" ||
      typeof evidence.documentId !== "string" ||
      typeof evidence.documentName !== "string" ||
      typeof evidence.documentVersionId !== "string" ||
      typeof evidence.documentVersion !== "number" ||
      typeof evidence.sourceChecksum !== "string" ||
      typeof evidence.traceId !== "string"
    ) {
      return [];
    }
    return [
      {
        evidenceId: evidence.evidenceId,
        kind:
          evidence.kind === "graph" || evidence.kind === "chunk"
            ? evidence.kind
            : fallbackKind,
        quote: evidence.quote,
        documentId: evidence.documentId,
        documentName: evidence.documentName,
        sourcePermission:
          typeof evidence.sourcePermission === "string"
            ? evidence.sourcePermission
            : "local_only",
        sourceRef:
          typeof evidence.sourceRef === "string" ? evidence.sourceRef : null,
        documentVersionId: evidence.documentVersionId,
        documentVersion: evidence.documentVersion,
        sourceChecksum: evidence.sourceChecksum,
        chunkId: typeof evidence.chunkId === "string" ? evidence.chunkId : null,
        pageNumber:
          typeof evidence.pageNumber === "number" ? evidence.pageNumber : null,
        traceId: evidence.traceId,
      },
    ];
  });
}

export function WorkspaceRunResult({
  projectId,
  runId,
  initialStatus,
  providerLabel = "Senopati",
  focusOnMount = true,
  displayAnswer = true,
  chatPresentation = false,
  userPrompt = "",
  initialAnswer = null,
  conversationContextPrompts = [],
  onCompleted,
  onStatusChange,
}: {
  projectId: string;
  runId: string;
  initialStatus: string;
  providerLabel?: string;
  focusOnMount?: boolean;
  displayAnswer?: boolean;
  chatPresentation?: boolean;
  userPrompt?: string;
  initialAnswer?: string | null;
  conversationContextPrompts?: readonly string[];
  onCompleted?: (text: string) => void;
  onStatusChange?: (status: string) => void;
}) {
  const runKey = `${projectId}:${runId}`;
  const headingRef = useRef<HTMLDivElement>(null);
  const onCompletedRef = useRef(onCompleted);
  const onStatusChangeRef = useRef(onStatusChange);
  const userPromptRef = useRef(userPrompt);
  const conversationContextPromptsRef = useRef(conversationContextPrompts);
  const [snapshot, setSnapshot] = useState<RunResultSnapshot>({
    key: "",
    status: initialStatus,
    text: null,
    completed: false,
    failed: false,
    errorCode: null,
    connection: "connecting",
    activityEvents: [],
    steps: [],
    omitted: 0,
    invalidEvent: false,
    recommendation: null,
    workspaceChatOutcome: null,
    optimizationEvidenceStatus: null,
    retrievalStrategy: null,
    effectiveRetrievalStrategy: null,
    retrievalReason: null,
    retrievalEvidenceStatus: null,
    retrievalEvidence: [],
    retrievalTraceIds: [],
    graphSnapshotId: null,
    workspaceTrace: [],
    traceSteps: [],
  });
  const runSnapshot =
    snapshot.key === runKey
      ? snapshot
      : {
          key: runKey,
          status: initialStatus,
          text: null,
          completed: false,
          failed: false,
          errorCode: null,
          connection: "connecting" as const,
          activityEvents: [],
          steps: [],
          omitted: 0,
          invalidEvent: false,
          recommendation: null,
          workspaceChatOutcome: null,
          optimizationEvidenceStatus: null,
          retrievalStrategy: null,
          effectiveRetrievalStrategy: null,
          retrievalReason: null,
          retrievalEvidenceStatus: null,
          retrievalEvidence: [],
          retrievalTraceIds: [],
          graphSnapshotId: null,
          workspaceTrace: [],
          traceSteps: [],
        };
  const current =
    initialStatus === "canceled" && !runSnapshot.completed
      ? { ...runSnapshot, status: "canceled" }
      : initialAnswer && !runSnapshot.completed
        ? {
            ...runSnapshot,
            status: "succeeded",
            text: initialAnswer,
            completed: true,
            failed: false,
          }
        : runSnapshot;
  const label = statusLabel(current.status, current.completed, current.failed);
  const terminal =
    isTerminal(current.status) || current.completed || current.failed;

  useEffect(() => {
    onCompletedRef.current = onCompleted;
    onStatusChangeRef.current = onStatusChange;
    userPromptRef.current = userPrompt;
    conversationContextPromptsRef.current = conversationContextPrompts;
  }, [onCompleted, onStatusChange, userPrompt, conversationContextPrompts]);

  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus();
    const replayMode =
      initialAnswer !== null && isTerminal(initialStatus)
        ? "?snapshot=completed"
        : "";
    const source = new EventSource(
      `/api/projects/${projectId}/runs/${runId}/events${replayMode}`,
    );
    let lastSequence = 0;
    let stopped = false;

    const closeAfterTerminal = () => {
      stopped = true;
      source.close();
      setSnapshot((previous) => {
        const base = previous.key === runKey ? previous : current;
        return { ...base, connection: "closed" };
      });
    };

    source.onopen = () => {
      if (stopped) return;
      setSnapshot((previous) => {
        const base = previous.key === runKey ? previous : current;
        return { ...base, connection: "connected" };
      });
    };
    source.onerror = () => {
      if (stopped) return;
      setSnapshot((previous) => {
        const base = previous.key === runKey ? previous : current;
        return {
          ...base,
          connection:
            source.readyState === EventSource.CLOSED
              ? "closed"
              : "reconnecting",
        };
      });
    };

    const reportInvalid = () => {
      if (stopped) return;
      setSnapshot((previous) => ({
        ...(previous.key === runKey ? previous : current),
        invalidEvent: true,
      }));
    };
    source.addEventListener("run.stream.ended", (message) => {
      if (stopped) return;
      try {
        const { status } = JSON.parse((message as MessageEvent<string>).data);
        if (!terminalStatuses.has(status)) return reportInvalid();
        setSnapshot((previous) => ({
          ...(previous.key === runKey ? previous : current),
          status,
          failed: status === "failed",
        }));
        onStatusChangeRef.current?.(status);
        closeAfterTerminal();
      } catch {
        reportInvalid();
      }
    });

    const onMessage = (message: MessageEvent<string>) => {
      try {
        const value: unknown = JSON.parse(message.data);
        if (stopped) return;
        if (!isRunEvent(value) || value.eventType !== message.type)
          return reportInvalid();
        if (value.sequence <= lastSequence) return;
        lastSequence = value.sequence;
        const event = value;
        const payload = event.payload;
        const step = progressStep(event.eventType, payload);
        const workspaceChat =
          event.eventType === "run.completed" &&
          typeof payload.workspaceChat === "object" &&
          payload.workspaceChat !== null &&
          !Array.isArray(payload.workspaceChat)
            ? (payload.workspaceChat as Record<string, unknown>)
            : null;
        const workspaceChatOutcome =
          typeof workspaceChat?.outcome === "string"
            ? workspaceChat.outcome
            : null;
        const optimizationEvidenceStatus =
          typeof workspaceChat?.optimizationEvidenceStatus === "string"
            ? workspaceChat.optimizationEvidenceStatus
            : null;
        const retrievalStrategy =
          typeof workspaceChat?.retrievalStrategy === "string"
            ? workspaceChat.retrievalStrategy
            : null;
        const effectiveRetrievalStrategy =
          typeof workspaceChat?.effectiveRetrievalStrategy === "string"
            ? workspaceChat.effectiveRetrievalStrategy
            : null;
        const retrievalReason =
          typeof workspaceChat?.retrievalReason === "string"
            ? workspaceChat.retrievalReason
            : null;
        const graphSnapshotId =
          typeof workspaceChat?.graphSnapshotId === "string"
            ? workspaceChat.graphSnapshotId
            : null;
        const graphEvidenceStatus =
          typeof workspaceChat?.graphEvidenceStatus === "string"
            ? workspaceChat.graphEvidenceStatus
            : null;
        const retrievalEvidenceStatus =
          typeof workspaceChat?.retrievalEvidenceStatus === "string"
            ? workspaceChat.retrievalEvidenceStatus
            : graphEvidenceStatus;
        const retrievalEvidence = parseWorkspaceRetrievalEvidence(
          workspaceChat?.retrievalEvidence,
          effectiveRetrievalStrategy === "graph" ? "graph" : "chunk",
        );
        const legacyGraphEvidence = parseWorkspaceRetrievalEvidence(
          workspaceChat?.graphEvidence,
        );
        const selectedRetrievalEvidence = retrievalEvidence.length
          ? retrievalEvidence
          : legacyGraphEvidence;
        const retrievalTraceIds = Array.isArray(
          workspaceChat?.retrievalTraceIds,
        )
          ? workspaceChat.retrievalTraceIds.filter(
              (traceId): traceId is string => typeof traceId === "string",
            )
          : [...new Set(selectedRetrievalEvidence.map((item) => item.traceId))];
        const workspaceTrace = parseWorkspaceTrace(workspaceChat?.trace);
        const trace = workspaceChat?.trace;
        const skipped =
          trace && typeof trace === "object" && "omittedSteps" in trace
            ? trace.omittedSteps
            : null;
        const rawRecommendation = workspaceChat?.recommendation;
        let recommendation: WorkspaceChatRecommendation | null = null;
        if (
          typeof rawRecommendation === "object" &&
          rawRecommendation !== null &&
          !Array.isArray(rawRecommendation)
        ) {
          const candidate = rawRecommendation as Record<string, unknown>;
          if (
            typeof candidate.text === "string" &&
            typeof candidate.changeSummary === "string" &&
            typeof candidate.riskSummary === "string"
          ) {
            recommendation = {
              text: candidate.text,
              changeSummary: candidate.changeSummary,
              riskSummary: candidate.riskSummary,
            };
          }
        }
        const traceStep = traceStepFromEvent(event);
        setSnapshot((previous) => {
          const base = previous.key === runKey ? previous : current;
          return {
            ...base,
            activityEvents:
              event.eventType === "output.delta"
                ? base.activityEvents
                : [...base.activityEvents, event].slice(-32),
            steps: step ? [...base.steps, step].slice(-128) : base.steps,
            omitted:
              workspaceTrace.length &&
              !base.steps.some((s) => s.tool) &&
              typeof skipped === "number" &&
              Number.isSafeInteger(skipped) &&
              skipped > 0
                ? skipped
                : base.omitted + (step && base.steps.length >= 128 ? 1 : 0),
            recommendation: recommendation ?? base.recommendation,
            workspaceChatOutcome:
              workspaceChatOutcome ?? base.workspaceChatOutcome,
            optimizationEvidenceStatus:
              optimizationEvidenceStatus ?? base.optimizationEvidenceStatus,
            retrievalStrategy: retrievalStrategy ?? base.retrievalStrategy,
            effectiveRetrievalStrategy:
              effectiveRetrievalStrategy ?? base.effectiveRetrievalStrategy,
            retrievalReason: retrievalReason ?? base.retrievalReason,
            graphSnapshotId: graphSnapshotId ?? base.graphSnapshotId,
            retrievalEvidenceStatus:
              retrievalEvidenceStatus ?? base.retrievalEvidenceStatus,
            retrievalEvidence:
              retrievalStrategy !== null
                ? selectedRetrievalEvidence
                : base.retrievalEvidence,
            retrievalTraceIds:
              retrievalStrategy !== null
                ? retrievalTraceIds
                : base.retrievalTraceIds,
            workspaceTrace: workspaceTrace.length
              ? workspaceTrace
              : base.workspaceTrace,
            traceSteps: traceStep
              ? mergeTraceStep(base.traceSteps, traceStep)
              : base.traceSteps,
          };
        });
        const nextStatus =
          (event.eventType === "run.status" ||
            event.eventType === "run.completed" ||
            event.eventType === "run.failed") &&
          typeof payload.status === "string"
            ? payload.status
            : null;
        const answerText =
          event.eventType === "run.completed" &&
          (nextStatus === null || nextStatus === "succeeded") &&
          typeof payload.text === "string"
            ? formatAssistantTextForDisplay(
                payload.text,
                userPromptRef.current,
                conversationContextPromptsRef.current,
              )
            : null;

        if (
          nextStatus &&
          (!isTerminal(initialStatus) || isTerminal(nextStatus))
        ) {
          onStatusChangeRef.current?.(nextStatus);
        }
        if (
          event.eventType === "run.completed" &&
          answerText !== null &&
          !initialAnswer
        ) {
          onCompletedRef.current?.(answerText);
        }

        setSnapshot((previous) => {
          const base = previous.key === runKey ? previous : current;
          if (
            event.eventType === "run.completed" &&
            (nextStatus === null || nextStatus === "succeeded")
          ) {
            return {
              ...base,
              status: nextStatus ?? "succeeded",
              text: answerText ?? "",
              completed: true,
              failed: false,
            };
          }
          if (event.eventType === "run.failed") {
            return {
              ...base,
              status: nextStatus ?? "failed",
              failed:
                nextStatus !== "interrupted_unknown" &&
                nextStatus !== "canceled",
              errorCode:
                typeof payload.errorCode === "string"
                  ? payload.errorCode
                  : null,
            };
          }
          if (nextStatus === "failed") {
            return {
              ...base,
              status: nextStatus,
              failed: true,
              errorCode:
                typeof payload.errorCode === "string"
                  ? payload.errorCode
                  : base.errorCode,
            };
          }
          const reason =
            typeof payload.reason === "string" ? payload.reason : null;
          const errorCode =
            typeof payload.errorCode === "string" ? payload.errorCode : reason;
          return {
            ...base,
            status: nextStatus ?? base.status,
            errorCode:
              nextStatus?.startsWith("paused_") && errorCode
                ? errorCode
                : base.errorCode,
          };
        });

        if (
          event.eventType === "run.completed" ||
          event.eventType === "run.failed" ||
          (event.eventType === "run.status" &&
            nextStatus !== null &&
            terminalStatuses.has(nextStatus))
        ) {
          // A paused run can still move on (retry or cancel), so the stream
          // stays open for paused statuses and later events are not missed.
          closeAfterTerminal();
        }
      } catch {
        reportInvalid();
      }
    };

    for (const eventName of eventNames)
      source.addEventListener(eventName, onMessage as EventListener);

    return () => {
      stopped = true;
      source.close();
    };
    // The run key identifies the event stream; a keyed remount resets replay state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusOnMount, projectId, runId, runKey]);

  const needsAttention =
    current.failed ||
    current.status === "interrupted_unknown" ||
    current.status.startsWith("paused_");
  const badgeVariant = current.completed
    ? "success"
    : needsAttention
      ? "warning"
      : "muted";

  const steps =
    current.steps.some((s) => s.tool) || !current.workspaceTrace.length
      ? current.steps
      : current.workspaceTrace.map(traceProgress);
  const latest = steps.at(-1);
  const lastFailure = [...steps].reverse().find((s) => s.state === "failed");
  const activeLabel =
    current.status === "cancel_requested"
      ? "Permintaan berhenti sedang diproses"
      : latest
        ? latest.state === "start"
          ? latest.label
          : [latest.label, stepLabel(latest)].filter(Boolean).join(" • ")
        : current.status === "queued"
          ? "Menunggu giliran"
          : "Menyiapkan jawaban";
  const chatAnswerLabel =
    current.workspaceChatOutcome === "clarification_required"
      ? "Klarifikasi Senopati"
      : `Jawaban ${providerLabel}`;

  const retrievalEvidenceShown = Boolean(
    current.retrievalEvidenceStatus &&
    current.retrievalEvidenceStatus !== "not_requested",
  );
  const optimizationSummary = [
    current.effectiveRetrievalStrategy
      ? (retrievalStrategyLabels[current.effectiveRetrievalStrategy] ??
        "Pencarian dokumen")
      : null,
    current.retrievalEvidenceStatus === "evidence_included"
      ? `${current.retrievalEvidence.length} kutipan`
      : null,
  ]
    .filter(Boolean)
    .join(", ");

  if (chatPresentation) {
    return (
      <section
        className={styles.chatAnswer}
        aria-label={chatAnswerLabel}
        data-state={
          current.failed
            ? "failed"
            : current.completed
              ? "complete"
              : terminal
                ? "stopped"
                : "working"
        }
      >
        <div className={styles.chatAnswerHeading}>
          <strong>
            {current.workspaceChatOutcome === "clarification_required"
              ? "Senopati"
              : providerLabel}
          </strong>
          <span>
            {current.completed
              ? current.workspaceChatOutcome === "clarification_required"
                ? "Klarifikasi"
                : "Jawaban"
              : label}
          </span>
        </div>
        {current.workspaceChatOutcome === "no_change_recommended" ? (
          <p className="helper" role="status">
            Senopati meneruskan pertanyaan asli ke {providerLabel} tanpa
            perubahan. Belum diuji dengan contoh.
          </p>
        ) : null}

        {current.optimizationEvidenceStatus === "rewrite_unscored" ? (
          <p className="helper" role="status">
            Prompt ini disusun ulang oleh Senopati dan dikirim ke{" "}
            {providerLabel} apa adanya. Belum ada penilaian pada contoh uji.
          </p>
        ) : null}

        {current.invalidEvent ? (
          <p className="helper" role="status">
            Sebagian pembaruan tidak terbaca. Periksa aktivitas lengkap untuk
            memastikan hasilnya.
          </p>
        ) : null}
        {steps.length ? (
          <details className={styles.steps}>
            <summary>
              Jejak langkah ({steps.length})
              {lastFailure ? " • Ada langkah yang gagal" : ""}
            </summary>
            {current.omitted ? (
              <p>
                {current.omitted} langkah lain tersedia di aktivitas lengkap.
              </p>
            ) : null}
            <ol aria-label="Langkah pengerjaan">
              {steps.map((step, i) => (
                <li key={i + current.omitted} data-state={step.state}>
                  <span>
                    {step.label}
                    {step.tool ? <code>{step.tool}</code> : null}
                  </span>
                  <small>{stepLabel(step)}</small>
                </li>
              ))}
            </ol>
          </details>
        ) : null}

        {current.recommendation || retrievalEvidenceShown ? (
          <details className={styles.optimized}>
            <summary>
              <OptimizationMark />
              <b>Dioptimasi Senopati</b>
              {optimizationSummary ? (
                <span className={styles.optimizedMeta}>
                  {optimizationSummary}
                </span>
              ) : null}
              <ChevronDown
                className={styles.optimizedChevron}
                aria-hidden="true"
                size={15}
              />
            </summary>
            <div className={styles.optimizedBody}>
              {current.recommendation ? (
                <section
                  className={styles.chatRecommendation}
                  aria-label={`Prompt hasil susunan Senopati yang dikirim ke ${providerLabel}`}
                >
                  <div>
                    <strong>
                      Prompt hasil susunan Senopati, dikirim ke {providerLabel}
                    </strong>
                    <p>{current.recommendation.changeSummary}</p>
                    <p>Risiko: {current.recommendation.riskSummary}</p>
                  </div>
                  <pre>{current.recommendation.text}</pre>
                </section>
              ) : null}

              {current.retrievalEvidenceStatus &&
              current.retrievalEvidenceStatus !== "not_requested" ? (
                <section
                  className={styles.chatGraphEvidence}
                  aria-label={
                    current.effectiveRetrievalStrategy === "graph"
                      ? `Kutipan terkait untuk ${providerLabel}`
                      : `Kutipan dokumen untuk ${providerLabel}`
                  }
                >
                  <div>
                    <strong>
                      {current.effectiveRetrievalStrategy === "graph"
                        ? `Kutipan terkait untuk ${providerLabel}`
                        : `Kutipan dokumen untuk ${providerLabel}`}
                    </strong>
                    <p>
                      {current.retrievalReason
                        ? retrievalReasonLabel(current.retrievalReason)
                        : ""}{" "}
                      {current.retrievalEvidenceStatus === "evidence_included"
                        ? `${current.retrievalEvidence.length} kutipan sumber digunakan`
                        : current.retrievalEvidenceStatus ===
                            "no_evidence_found"
                          ? "Tidak ada kutipan yang cocok."
                          : current.retrievalEvidenceStatus ===
                              "retrieval_not_run"
                            ? "Dokumen tidak ditelusuri."
                            : "Kutipan tidak tersedia."}
                    </p>
                  </div>
                  {current.graphSnapshotId ||
                  current.retrievalTraceIds.length ? (
                    <details>
                      <summary>Referensi pencarian</summary>
                      {current.graphSnapshotId ? (
                        <p>Versi peta hubungan {current.graphSnapshotId}</p>
                      ) : null}
                      <p>{current.retrievalTraceIds.join(", ")}</p>
                    </details>
                  ) : null}
                  {current.retrievalEvidence.length ? (
                    <ul>
                      {current.retrievalEvidence.map((evidence) => (
                        <li key={evidence.evidenceId}>
                          <div className={styles.chatGraphEvidenceSource}>
                            <strong>{evidence.documentName}</strong>
                            <span>
                              Versi {evidence.documentVersion}. Izin berbagi
                              sudah diperiksa.
                            </span>
                            <details>
                              <summary>Identitas sumber</summary>
                              <span>Versi {evidence.documentVersionId}</span>
                              <span>
                                Sidik berkas {evidence.sourceChecksum}
                              </span>
                              {evidence.chunkId ? (
                                <span>Bagian {evidence.chunkId}</span>
                              ) : null}
                              <span>Pencarian {evidence.traceId}</span>
                            </details>
                          </div>
                          <blockquote>{evidence.quote}</blockquote>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </div>
          </details>
        ) : null}

        {current.completed && displayAnswer ? (
          current.text ? (
            <WorkspaceMessage
              content={current.text}
              className={styles.chatAnswerContent}
            />
          ) : (
            <p className="helper" role="status">
              Proses selesai tanpa jawaban tertulis. Periksa aktivitas lengkap.
            </p>
          )
        ) : current.completed ? (
          <p className="helper" role="status">
            Jawaban diterima dari {providerLabel}.
          </p>
        ) : current.status === "interrupted_unknown" ? (
          <p className="error-message" role="status">
            Koneksi terputus sebelum jawaban dapat dipastikan. Periksa aktivitas
            sebelum mencoba lagi.
          </p>
        ) : current.failed || current.status === "failed" ? (
          <div>
            <p className="error-message" role="status">
              Saya belum dapat menyelesaikan jawaban ini.{" "}
              {lastFailure
                ? `Langkah yang gagal adalah “${lastFailure.label}”.`
                : "Periksa aktivitas lengkap sebelum mencoba lagi."}
            </p>
          </div>
        ) : current.status.startsWith("paused_") ? (
          <p className="helper" role="status">
            {current.status === "paused_quota"
              ? "Batas penggunaan tercapai. Periksa kuota sebelum melanjutkan."
              : current.status === "paused_awaiting_user"
                ? "Jawab pertanyaan klarifikasi untuk melanjutkan."
                : "Proses dijeda. Periksa pengaturan koneksi untuk melanjutkan."}
          </p>
        ) : current.status === "canceled" ? (
          <p className="helper" role="status">
            Permintaan dibatalkan.
          </p>
        ) : current.connection === "reconnecting" ? (
          <p className="helper" role="status">
            Koneksi terputus. Sedang menyambungkan kembali.
          </p>
        ) : current.connection === "closed" || terminal ? (
          <p className="helper" role="status">
            Pembaruan berhenti. Buka aktivitas lengkap untuk memeriksa hasilnya.
          </p>
        ) : (
          <div
            className={styles.chatAnswerPending}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <PendingDots />
            <span>
              {activeLabel}
              {latest?.tool && current.status !== "cancel_requested" ? (
                <code className={styles.activeTool}>{latest.tool}</code>
              ) : null}
            </span>
          </div>
        )}

        <div className={styles.chatToolbar}>
          {current.completed && displayAnswer && current.text ? (
            <CopyAnswerButton text={current.text} />
          ) : null}
          <RunTokenBreakdown
            projectId={projectId}
            runId={runId}
            ready={terminal}
            mode="workspace_chat"
          />
          {current.activityEvents.length || current.errorCode ? (
            <details className={styles.chatActivity}>
              <summary>Detail kegiatan</summary>
              <div className={styles.activityContent}>
                {current.errorCode ? (
                  <section className={styles.failureDetails}>
                    <h3>Kode untuk bantuan</h3>
                    <code>{current.errorCode}</code>
                  </section>
                ) : null}
                {current.traceSteps.length ? (
                  <AgentTrace
                    steps={current.traceSteps}
                    running={!terminal}
                    showFlow
                  />
                ) : current.activityEvents.length ? (
                  <RunActivityList
                    events={current.activityEvents}
                    context={{ providerLabel }}
                    label="Aktivitas percakapan"
                  />
                ) : null}
              </div>
            </details>
          ) : null}
          <Link
            className="workspace-result-link"
            href={`/runs?run=${encodeURIComponent(runId)}&project=${encodeURIComponent(projectId)}`}
          >
            Lihat aktivitas lengkap
          </Link>
          {needsAttention && current.status === "paused_auth_required" ? (
            <Link className="workspace-result-link" href="/settings">
              Periksa koneksi
            </Link>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <Card className="workspace-run-result">
      <CardHeader className="card-heading-row">
        <div>
          <div
            ref={headingRef}
            role="group"
            aria-label={`Jawaban ${providerLabel}`}
            tabIndex={-1}
          >
            <CardTitle>Jawaban {providerLabel}</CardTitle>
          </div>
          <CardDescription>
            Status dan jawaban diambil dari riwayat permintaan ini.
          </CardDescription>
        </div>
        <Badge variant={badgeVariant}>{label}</Badge>
      </CardHeader>
      <CardContent>
        {current.completed && displayAnswer ? (
          current.text ? (
            <div
              role="region"
              className="workspace-run-answer"
              aria-label="Jawaban hasil prompt"
              aria-live="polite"
            >
              <WorkspaceMessage content={current.text} />
            </div>
          ) : (
            <p className="helper" role="status">
              Proses selesai tanpa jawaban tertulis.
            </p>
          )
        ) : current.completed ? (
          <p className="helper" role="status">
            Jawaban diterima dari {providerLabel}.
          </p>
        ) : current.status === "interrupted_unknown" ? (
          <p className="error-message" role="status">
            Koneksi terputus sebelum jawaban dapat dipastikan. Periksa aktivitas
            sebelum mencoba lagi.
          </p>
        ) : current.failed || current.status === "failed" ? (
          <div>
            <p className="error-message" role="status">
              Proses gagal. Periksa aktivitas lengkap sebelum mencoba lagi.
            </p>
          </div>
        ) : current.status.startsWith("paused_") ? (
          <p className="helper" role="status">
            Proses dijeda. Periksa koneksi ke {providerLabel} atau buka
            aktivitas lengkap.
          </p>
        ) : current.connection === "reconnecting" ? (
          <p className="helper" role="status">
            Koneksi hasil terputus. Sedang mencoba memuat jawaban kembali.
          </p>
        ) : current.connection === "closed" && terminal ? (
          <p className="helper" role="status">
            Run selesai, tetapi jawabannya tidak tersedia. Buka aktivitas
            lengkap untuk memeriksa statusnya.
          </p>
        ) : current.status === "queued" ? (
          <p className="helper" role="status" aria-live="polite">
            Menunggu {providerLabel} mulai menjawab
          </p>
        ) : (
          <p className="helper" role="status" aria-live="polite">
            {providerLabel} sedang menyiapkan jawaban
          </p>
        )}
        <RunTokenBreakdown
          projectId={projectId}
          runId={runId}
          ready={terminal}
          mode="workspace_chat"
        />
        {current.activityEvents.length || current.errorCode ? (
          <details className={styles.activity}>
            <summary>Detail kegiatan</summary>
            <div className={styles.activityContent}>
              {current.errorCode ? (
                <section className={styles.failureDetails}>
                  <h3>Kode untuk bantuan</h3>
                  <code>{current.errorCode}</code>
                </section>
              ) : null}
              {current.activityEvents.length ? (
                <RunActivityList
                  events={current.activityEvents}
                  context={{ providerLabel }}
                  label="Urutan aktivitas terbaru"
                  maxEvents={5}
                />
              ) : null}
            </div>
          </details>
        ) : null}
        <div className="workspace-run-result-actions">
          {current.status.startsWith("paused_") ? (
            <Link className="knowledge-link" href="/settings">
              Buka Pengaturan
            </Link>
          ) : null}
          <Link
            className="workspace-result-link"
            href={`/runs?run=${encodeURIComponent(runId)}&project=${encodeURIComponent(projectId)}`}
          >
            Buka aktivitas lengkap
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
