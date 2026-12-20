"use client";

import {
  findMainTarget,
  mainTargetLabel,
  saveMainTarget,
  mainTargetModels,
  mainTargetProviderOf,
  type MainTargetProvider,
} from "@/lib/main-target";
import {
  MAX_WORKSPACE_SELECTED_SOURCE_IDS,
  type ProviderConnectionState,
} from "@promptlab/contracts";
import {
  ArrowUp,
  ArrowUpRight,
  Eye,
  ChevronDown,
  Pin,
  Ellipsis,
  FolderOpen,
  LoaderCircle,
  CodeXml,
  BookOpen,
  MessageSquareText,
  Settings2,
  Menu as MenuIcon,
  PanelRight,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { PromptLabMark } from "./app-shell";
import { AnswerMode, useAnswerMode } from "./answer-mode";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import {
  PINS_EVENT,
  conversationCollectionUrl,
  conversationTime,
  groupConversations,
  parsePins,
  pinStorageKey,
  subscribePins,
} from "@/lib/conversation-history";

import { useProjectScope } from "@/components/project-scope";
import {
  fetchKnowledgeSourceSummariesByIds,
  KnowledgeSourcePageControls,
  type KnowledgeSourceSummary,
  useKnowledgeSourcePage,
} from "@/components/knowledge-source-page";
import { LocalFileReview } from "@/components/local-file-review";
import { LocalSourceBrowser } from "@/components/local-source-browser";
import { ResizeHandle } from "@/components/resize-handle";
import {
  OptimizerModelQuickPicker,
  useOptimizerSettings,
} from "@/components/optimizer-model-picker";
import { useSidebar } from "@/components/sidebar-slot";
import { useResizableWidth } from "@/components/use-resizable-width";
import {
  ComposerChoicePill,
  type ComposerChoiceOption,
} from "@/components/workspace-composer-controls";
import { WorkspaceRunResult } from "@/components/workspace-run-result";
import { Button } from "@/components/ui/button";
import { createBrowserUuid } from "@/lib/browser-uuid";
import { withWorkspaceSendLock } from "@/lib/workspace-send-lock";
import {
  buildConversationPrompt,
  getActiveConversationSnapshot as readActiveConversationSnapshot,
  getConversationsSnapshot,
  isConversationTurnBlocking,
  mergeWorkspaceConversationLists,
  mergeWorkspaceConversationTurns,
  MAX_WORKSPACE_MESSAGE_CHARACTERS,
  parseWorkspaceConversation,
  readConversations,
  subscribeWorkspaceStorage,
  writeActiveConversation,
  writeConversations,
  type WorkspaceConversation,
  type WorkspacePreference,
  type WorkspaceRetrievalStrategy,
  type WorkspaceRunCreateRequest,
  type WorkspaceTurn,
} from "@/lib/workspace-conversations";
import {
  validateConversationSourceSelection,
  WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE,
} from "@/lib/workspace-conversation-consent";

import { WorkspaceMessage } from "./workspace-message";
import styles from "./workspace-conversation.module.css";

interface ProviderPayload {
  providers?: ProviderConnectionState[];
  mainTargetProvider?: string;
  claudeModels?: Array<{
    id: string;
    displayName: string;
    supportedReasoningEfforts?: string[];
    defaultReasoningEffort?: string | null;
  }>;
  codexModels?: Array<{
    id: string;
    displayName: string;
    supportedReasoningEfforts?: string[];
    defaultReasoningEffort?: string | null;
  }>;
}

interface ProviderSnapshot {
  projectId: string;
  providers: ProviderConnectionState[];
  mainTarget: MainTargetProvider;
  codexModels: NonNullable<ProviderPayload["codexModels"]>;
  error: string | null;
}

type KnowledgeSource = KnowledgeSourceSummary;

interface SourceSnapshot {
  projectId: string;
  sourceIdsKey: string;
  lookupIdsKey: string | null;
  sources: KnowledgeSource[];
  error: string | null;
  loading: boolean;
}

interface ConversationHistorySnapshot {
  projectId: string;
  status: "loading" | "ready" | "error";
  error: string | null;
}

const emptyWorkspaceConversations: WorkspaceConversation[] = [];
const emptyProviderConnections: ProviderConnectionState[] = [];
const emptyCodexModels: NonNullable<ProviderPayload["codexModels"]> = [];
const emptyKnowledgeSources: KnowledgeSource[] = [];
const getServerConversationsSnapshot = () => emptyWorkspaceConversations;
const getServerActiveConversationSnapshot = () => null;

function mergeKnowledgeSources(
  ...sourceLists: KnowledgeSource[][]
): KnowledgeSource[] {
  const sourcesById = new Map<string, KnowledgeSource>();
  for (const sources of sourceLists) {
    for (const source of sources) sourcesById.set(source.id, source);
  }
  return [...sourcesById.values()];
}

function unavailableKnowledgeSource(id: string): KnowledgeSource {
  return {
    id,
    displayName: "Sumber tidak tersedia",
    sourceKind: "unknown",
    permission: "local_only",
    updatedAt: "",
    deleted: true,
    version: null,
    versionId: null,
    checksum: null,
    eligible: false,
    contentType: null,
    wordCount: null,
    extractStatus: "deleted",
    chunkCount: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readResponse(
  response: Response,
): Promise<Record<string, unknown>> {
  const payload: unknown = await response.json().catch(() => null);
  return isRecord(payload) ? payload : {};
}

function responseError(
  payload: Record<string, unknown>,
  fallback: string,
): string {
  if (typeof payload.message === "string") return payload.message;
  if (typeof payload.error === "string") return payload.error;
  return fallback;
}

function conversationRecordUrl(
  projectId: string,
  conversationId: string,
): string {
  return `${conversationCollectionUrl(projectId)}/${encodeURIComponent(conversationId)}`;
}

const preferenceOptions: ComposerChoiceOption[] = [
  { value: "efficiency", label: "Ringkas" },
  { value: "balanced", label: "Seimbang" },
  { value: "quality", label: "Mendalam" },
];

const THINKING_STANDARD_VALUE = "__standar__";

function thinkingEffortLabel(effort: string): string {
  switch (effort) {
    case "minimal":
      return "Minimal";
    case "low":
      return "Rendah";
    case "medium":
      return "Seimbang";
    case "high":
      return "Mendalam";
    case "xhigh":
      return "Sangat tinggi";
    case "max":
      return "Maksimal";
    default:
      return effort.replace(/[_-]+/gu, " ");
  }
}

function shortText(value: string, length = 56): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length > length
    ? `${normalized.slice(0, length - 1)}…`
    : normalized || "Percakapan baru";
}

function newConversation(
  preference: WorkspacePreference,
  sourceIds: string[],
  reasoningEffort: string | null = null,
  reasoningEffortMode: "selected" | "auto" = "selected",
  retrievalStrategy: WorkspaceRetrievalStrategy = "auto",
): WorkspaceConversation {
  const now = new Date().toISOString();
  return {
    id: createBrowserUuid(),
    title: "Percakapan baru",
    updatedAt: now,
    preference,
    reasoningEffort,
    reasoningEffortMode,
    retrievalStrategy,
    sourceIds,
    promptId: null,
    promptVersionId: null,
    turns: [],
  };
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Waktu tidak tersedia";
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function isRecentPause(turn: WorkspaceTurn) {
  const pausedAt = Date.parse(turn.updatedAt ?? turn.createdAt);
  return Number.isFinite(pausedAt) && Date.now() - pausedAt <= 10 * 60_000;
}

function statusText(status: string): string {
  if (status === "created") return "Permintaan diterima";
  if (status === "queued") return "Menunggu giliran";
  if (status === "running") return "Berjalan";
  if (status === "cancel_requested") return "Pembatalan sedang diproses";
  if (status === "succeeded") return "Eksekusi selesai";
  if (status === "failed" || status === "preparation_failed") return "Gagal";
  if (status === "canceled") return "Dibatalkan";
  if (status === "interrupted_unknown") return "Hasil belum diketahui";
  if (status === "run_creation_unconfirmed")
    return "Menunggu konfirmasi pengiriman";
  if (status.startsWith("paused_")) return "Perlu tindakan";
  if (status === "saving_prompt") return "Menyimpan permintaan";
  if (status === "creating_run") return "Mengirim permintaan";
  if (status === "preparing") return "Menyiapkan permintaan";
  return status;
}

export function WorkspaceConversation() {
  const { activeProject, activeProjectId } = useProjectScope();
  const optimizerSettingsState = useOptimizerSettings(activeProjectId);
  const optimizerSettings = optimizerSettingsState.data;
  const knowledgeSourcePage = useKnowledgeSourcePage(activeProjectId);
  const [targetRevision, setTargetRevision] = useState(0);
  const [savingTarget, setSavingTarget] = useState(false);
  const [providerSnapshot, setProviderSnapshot] =
    useState<ProviderSnapshot | null>(null);
  const [sourceSnapshot, setSourceSnapshot] = useState<SourceSnapshot | null>(
    null,
  );
  const [conversationHistorySnapshot, setConversationHistorySnapshot] =
    useState<ConversationHistorySnapshot | null>(null);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [deletingConversationId, setDeletingConversationId] = useState<
    string | null
  >(null);
  const [historyActionError, setHistoryActionError] = useState<string | null>(
    null,
  );
  const [historyStorageError, setHistoryStorageError] = useState(false);
  const [historyOverride, setHistoryOverride] = useState<{
    projectId: string;
    conversations: WorkspaceConversation[];
  } | null>(null);
  const [activeConversationOverride, setActiveConversationOverride] = useState<{
    projectId: string;
    conversationId: string | null;
  } | null>(null);
  const subscribeToStorage = useCallback(
    (listener: () => void) =>
      activeProjectId
        ? subscribeWorkspaceStorage(activeProjectId, listener)
        : () => {},
    [activeProjectId],
  );
  const getConversationSnapshot = useCallback(
    () => getConversationsSnapshot(window.localStorage, activeProjectId),
    [activeProjectId],
  );
  const getActiveConversationIdSnapshot = useCallback(
    () => readActiveConversationSnapshot(window.localStorage, activeProjectId),
    [activeProjectId],
  );
  const storedConversations = useSyncExternalStore(
    subscribeToStorage,
    getConversationSnapshot,
    getServerConversationsSnapshot,
  );
  const conversations =
    historyOverride?.projectId === activeProjectId
      ? historyOverride.conversations
      : storedConversations;
  const storedActiveConversationId = useSyncExternalStore(
    subscribeToStorage,
    getActiveConversationIdSnapshot,
    getServerActiveConversationSnapshot,
  );
  const activeConversationId =
    activeConversationOverride?.projectId === activeProjectId
      ? activeConversationOverride.conversationId
      : storedActiveConversationId;
  const [newConversationSettings, setNewConversationSettings] = useState<{
    projectId: string | null;
    preference: WorkspacePreference;
    reasoningEffort: string | null;
    reasoningEffortMode: "selected" | "auto";
    retrievalStrategy: WorkspaceRetrievalStrategy;
    sourceIds: string[];
  }>({
    projectId: null,
    preference: "balanced",
    reasoningEffort: null,
    reasoningEffortMode: "selected",
    retrievalStrategy: "auto",
    sourceIds: [],
  });
  const draftDialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState("");
  const draftRevisionRef = useRef(0);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [reconcilingTurnId, setReconcilingTurnId] = useState<string | null>(
    null,
  );
  const [cancelingTurnId, setCancelingTurnId] = useState<string | null>(null);
  const [retryingTurnId, setRetryingTurnId] = useState<string | null>(null);
  const autoSubmitAfterRetryRef = useRef(false);
  const autoRetriedTurnIdsRef = useRef(new Set<string>());
  const [conversationRunError, setConversationRunError] = useState<
    string | null
  >(null);
  const {
    slot: sidebarSlot,
    newSlot: sidebarNewSlot,
    mobileOpen: historyOpen,
    setMobileOpen: setHistoryOpen,
  } = useSidebar();
  const [contextPanelOpen, setContextPanelOpen] = useState(false);
  const contextResize = useResizableWidth({
    storageKey: "promptlab.workspace-context-width",
    defaultWidth: 340,
    min: 280,
    max: 560,
    edge: "left",
  });
  const [workspaceAccessOpen, setWorkspaceAccessOpen] = useState(false);
  const [fileReviewOpen, setFileReviewOpen] = useState(false);
  const [conversationSearch, setConversationSearch] = useState("");
  const composerRef = useRef<HTMLFormElement>(null);
  const conversationWriteQueueRef = useRef(new Map<string, Promise<void>>());
  const deletedConversationIdsRef = useRef(new Set<string>());

  function updateDraft(value: string) {
    draftRevisionRef.current += 1;
    setDraft(value);
  }

  useEffect(() => {
    const openSources = () => {
      if (window.location.hash === "#workspace-context-sources")
        setContextPanelOpen(true);
    };
    openSources();
    window.addEventListener("hashchange", openSources);
    return () => window.removeEventListener("hashchange", openSources);
  }, []);
  const [showSearch, setShowSearch] = useState(false);
  const { mode: answerMode } = useAnswerMode(activeProjectId);
  useEffect(() => {
    const textarea = composerRef.current?.querySelector("textarea");
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
  }, [draft]);

  const currentProviderSnapshot =
    providerSnapshot?.projectId === activeProjectId ? providerSnapshot : null;
  const currentSourceSnapshot =
    sourceSnapshot?.projectId === activeProjectId ? sourceSnapshot : null;
  const providers =
    currentProviderSnapshot?.providers ?? emptyProviderConnections;
  const codexModels = currentProviderSnapshot?.codexModels ?? emptyCodexModels;
  const mainTarget: MainTargetProvider =
    currentProviderSnapshot?.mainTarget ?? "codex_app_server";
  const mainName = mainTargetLabel(mainTarget);
  const pageSources = knowledgeSourcePage.sources;
  const providerError = currentProviderSnapshot?.error ?? null;
  const providerLoading = Boolean(activeProjectId) && !currentProviderSnapshot;
  const conversationHistoryStatus = !activeProjectId
    ? "ready"
    : conversationHistorySnapshot?.projectId === activeProjectId
      ? conversationHistorySnapshot.status
      : "loading";
  const conversationHistoryError =
    conversationHistorySnapshot?.projectId === activeProjectId
      ? conversationHistorySnapshot.error
      : null;
  const activeConversation =
    conversations.find((item) => item.id === activeConversationId) ?? null;
  const pendingSettings =
    newConversationSettings.projectId === activeProjectId
      ? newConversationSettings
      : {
          projectId: activeProjectId,
          preference: "balanced" as const,
          reasoningEffort: null,
          reasoningEffortMode: "selected" as const,
          retrievalStrategy: "auto" as const,
          sourceIds: [],
        };
  const preference =
    activeConversation?.preference ?? pendingSettings.preference;
  const selectedSourceIds =
    activeConversation?.sourceIds ?? pendingSettings.sourceIds;
  const selectedSourceIdsKey = JSON.stringify(
    [...new Set(selectedSourceIds)].sort(),
  );
  const selectedSourceDetails = useMemo(() => {
    const selectedIds = new Set(JSON.parse(selectedSourceIdsKey) as string[]);
    return (
      currentSourceSnapshot?.sources.filter((source) =>
        selectedIds.has(source.id),
      ) ?? emptyKnowledgeSources
    );
  }, [currentSourceSnapshot?.sources, selectedSourceIdsKey]);
  const sources = mergeKnowledgeSources(selectedSourceDetails, pageSources);
  const knownSourceIds = new Set([
    ...pageSources.map((source) => source.id),
    ...selectedSourceDetails.map((source) => source.id),
  ]);
  const unresolvedSelectedSourceIds = [...new Set(selectedSourceIds)].filter(
    (id) => !knownSourceIds.has(id),
  );
  const unresolvedSelectedSourceIdsKey = JSON.stringify(
    [...unresolvedSelectedSourceIds].sort(),
  );
  const sourceSnapshotMatchesSelection =
    currentSourceSnapshot?.sourceIdsKey === selectedSourceIdsKey;
  const selectedSourceErrorMatchesLookup =
    currentSourceSnapshot?.lookupIdsKey === null ||
    currentSourceSnapshot?.lookupIdsKey === unresolvedSelectedSourceIdsKey;
  const sourceError =
    knowledgeSourcePage.error ??
    (sourceSnapshotMatchesSelection && selectedSourceErrorMatchesLookup
      ? (currentSourceSnapshot?.error ?? null)
      : null);
  const sourceLoading =
    !sourceError &&
    (knowledgeSourcePage.loading ||
      (sourceSnapshotMatchesSelection &&
        Boolean(currentSourceSnapshot?.loading)) ||
      (Boolean(activeProjectId) &&
        !knowledgeSourcePage.loading &&
        unresolvedSelectedSourceIds.length > 0));
  const selectedRetrievalStrategy =
    activeConversation?.retrievalStrategy ?? pendingSettings.retrievalStrategy;
  const sourceSnapshotState = sourceError
    ? "failed"
    : sourceLoading
      ? "loading"
      : "ready";
  const selectedSourceValidation = validateConversationSourceSelection(
    selectedSourceIds,
    sources,
    sourceSnapshotState,
  );
  const sourceSelectionLimitExceeded =
    new Set(selectedSourceIds).size > MAX_WORKSPACE_SELECTED_SOURCE_IDS;

  useEffect(() => {
    if (
      !activeProjectId ||
      knowledgeSourcePage.loading ||
      knowledgeSourcePage.error
    )
      return;
    const selectedIds = [...new Set(selectedSourceIds)];
    if (!selectedIds.length) return;
    const selectedIdsSet = new Set(selectedIds);
    const knownIds = new Set([
      ...pageSources.map((source) => source.id),
      ...selectedSourceDetails.map((source) => source.id),
    ]);
    const unresolvedIds = selectedIds.filter((id) => !knownIds.has(id));
    if (!unresolvedIds.length) {
      return;
    }

    const projectId = activeProjectId;
    const controller = new AbortController();
    void fetchKnowledgeSourceSummariesByIds(
      projectId,
      unresolvedIds,
      controller.signal,
    )
      .then(({ sources: resolvedSources, missingIds }) => {
        if (controller.signal.aborted) return;
        const unavailableSources = missingIds.map(unavailableKnowledgeSource);
        setSourceSnapshot((previous) => ({
          projectId,
          sourceIdsKey: selectedSourceIdsKey,
          lookupIdsKey: null,
          sources: mergeKnowledgeSources(
            previous?.projectId === projectId
              ? previous.sources.filter((source) =>
                  selectedIdsSet.has(source.id),
                )
              : [],
            resolvedSources,
            unavailableSources,
          ),
          error: null,
          loading: false,
        }));
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setSourceSnapshot((previous) => ({
          projectId,
          sourceIdsKey: selectedSourceIdsKey,
          lookupIdsKey: JSON.stringify([...unresolvedIds].sort()),
          sources:
            previous?.projectId === projectId
              ? previous.sources.filter((source) =>
                  selectedIdsSet.has(source.id),
                )
              : [],
          error:
            cause instanceof Error
              ? cause.message
              : "Daftar sumber tidak tersedia.",
          loading: false,
        }));
      });
    return () => controller.abort();
  }, [
    activeProjectId,
    knowledgeSourcePage.error,
    knowledgeSourcePage.loading,
    pageSources,
    selectedSourceDetails,
    selectedSourceIdsKey,
    selectedSourceIds,
  ]);
  const blockingTurn =
    activeConversation?.turns.find((turn) =>
      isConversationTurnBlocking(turn.status, turn.followUpWithoutResult),
    ) ?? null;
  const selectedProviderModel = codexModels.find(
    (model) =>
      model.id ===
      providers.find(
        (provider) =>
          provider.provider === mainTarget &&
          provider.role === "target" &&
          provider.status === "verified",
      )?.requestedModel,
  );
  const supportedThinkingEfforts =
    selectedProviderModel?.supportedReasoningEfforts ?? [];
  const savedThinkingEffort =
    mainTarget === "vllm_local"
      ? answerMode === "auto"
        ? null
        : answerMode
      : (activeConversation?.reasoningEffort ??
        pendingSettings.reasoningEffort);
  const selectedThinkingEffortMode =
    mainTarget === "vllm_local"
      ? answerMode === "auto"
        ? "auto"
        : "selected"
      : (activeConversation?.reasoningEffortMode ??
        pendingSettings.reasoningEffortMode);
  const selectedThinkingEffort =
    selectedThinkingEffortMode !== "auto" && savedThinkingEffort
      ? savedThinkingEffort
      : "";
  const selectedThinkingEffortUnavailable =
    selectedThinkingEffort &&
    !supportedThinkingEfforts.includes(selectedThinkingEffort)
      ? selectedThinkingEffort
      : null;
  const selectedThinkingValue =
    selectedThinkingEffortMode === "auto" ? "auto" : selectedThinkingEffort;
  const defaultThinkingEffort =
    selectedProviderModel?.defaultReasoningEffort &&
    supportedThinkingEfforts.includes(
      selectedProviderModel.defaultReasoningEffort,
    )
      ? selectedProviderModel.defaultReasoningEffort
      : undefined;
  const thinkingOptions: ComposerChoiceOption[] = [
    { value: "auto", label: "Otomatis" },
    {
      value: THINKING_STANDARD_VALUE,
      label: `Standar${
        defaultThinkingEffort
          ? ` · ${thinkingEffortLabel(defaultThinkingEffort)}`
          : ""
      }`,
    },
    ...(selectedThinkingEffortUnavailable
      ? [
          {
            value: selectedThinkingEffortUnavailable,
            label: `${thinkingEffortLabel(selectedThinkingEffortUnavailable)} · tidak didukung model saat ini`,
            disabled: true,
          },
        ]
      : []),
    ...supportedThinkingEfforts.map((effort) => ({
      value: effort,
      label: thinkingEffortLabel(effort),
    })),
  ];
  const codexTarget = findMainTarget(providers, mainTarget);
  const codexModel = codexModels.find(
    (model) => model.id === codexTarget?.requestedModel,
  );
  const optimizerSelection = optimizerSettings?.selection ?? null;
  const optimizerConnection = optimizerSettings?.connection ?? null;
  const optimizerReady = Boolean(
    optimizerSelection &&
    optimizerConnection?.provider === optimizerSelection.provider &&
    optimizerConnection.requestedModel === optimizerSelection.model &&
    optimizerConnection.connectionStatus === "verified",
  );
  const codexTargetReady =
    codexTarget?.status === "verified" &&
    Boolean(codexTarget.requestedModel) &&
    Boolean(codexModel);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const activeSources = pageSources.filter(
    (source) => !source.deleted && source.eligible && source.versionId,
  );
  const pageSourceIds = new Set(pageSources.map((source) => source.id));
  const selectedSourcesOnOtherPages = selectedSourceIds.flatMap((id) => {
    if (pageSourceIds.has(id)) return [];
    const source = sourceById.get(id);
    return source ? [source] : [];
  });
  const hybridRetrievalReady =
    selectedSourceIds.length > 0 &&
    selectedSourceIds.every((sourceId) => {
      const source = sourceById.get(sourceId);
      return ["ready", "partial"].includes(
        source?.semanticReadiness?.status ?? "",
      );
    });
  const setActiveConversationId = useCallback(
    (conversationId: string | null) => {
      if (!activeProjectId) return;
      try {
        writeActiveConversation(
          window.localStorage,
          activeProjectId,
          conversationId,
        );
        setActiveConversationOverride(null);
      } catch {
        setActiveConversationOverride({
          projectId: activeProjectId,
          conversationId,
        });
        setHistoryStorageError(true);
      }
    },
    [activeProjectId],
  );

  useEffect(() => {
    if (!activeProjectId) return;

    const controller = new AbortController();
    let current = true;
    const projectId = activeProjectId;

    void fetch(`/api/providers?projectId=${encodeURIComponent(projectId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await readResponse(response);
        if (!response.ok)
          throw new Error(responseError(payload, "Provider tidak tersedia."));
        if (!current) return;
        const data = payload as ProviderPayload;
        setProviderSnapshot({
          projectId,
          providers: data.providers ?? [],
          mainTarget: mainTargetProviderOf(data),
          codexModels: mainTargetModels(data),
          error: null,
        });
      })
      .catch((cause: unknown) => {
        if (current && !controller.signal.aborted) {
          setProviderSnapshot({
            projectId,
            providers: [],
            mainTarget: "codex_app_server",
            codexModels: [],
            error:
              cause instanceof Error
                ? cause.message
                : "Status koneksi model tidak tersedia.",
          });
        }
      });

    return () => {
      current = false;
      controller.abort();
    };
  }, [activeProjectId, targetRevision]);
  async function switchTarget(next: MainTargetProvider) {
    if (
      !activeProjectId ||
      savingTarget ||
      sending ||
      blockingTurn ||
      next === mainTarget
    )
      return;
    setSavingTarget(true);
    try {
      await saveMainTarget(activeProjectId, next);
      setProviderSnapshot(null);
      setTargetRevision((v) => v + 1);
    } catch {
      setSendError("Model utama gagal diubah. Coba lagi.");
    } finally {
      setSavingTarget(false);
    }
  }

  useEffect(() => {
    if (!activeProjectId) return;

    const controller = new AbortController();
    let current = true;
    const projectId = activeProjectId;
    // A different project already derives "loading" until its history arrives.
    void (async () => {
      const response = await fetch(conversationCollectionUrl(projectId), {
        cache: "no-store",
        signal: controller.signal,
      });
      const payload = await readResponse(response);
      if (!response.ok || !Array.isArray(payload.conversations)) {
        throw new Error(
          responseError(payload, "Riwayat percakapan tidak dapat dimuat."),
        );
      }
      const stored = payload.conversations.map(parseWorkspaceConversation);
      if (stored.some((conversation) => conversation === null)) {
        throw new Error("Sebagian riwayat percakapan tidak dapat dibaca.");
      }
      const remoteConversations = stored.filter(
        (conversation): conversation is WorkspaceConversation =>
          conversation !== null,
      );
      for (const conversation of remoteConversations) {
        deletedConversationIdsRef.current.delete(
          `${projectId}:${conversation.id}`,
        );
      }
      const localConversations = readConversations(
        window.localStorage,
        projectId,
      ).filter(
        (conversation) =>
          !deletedConversationIdsRef.current.has(
            `${projectId}:${conversation.id}`,
          ),
      );
      const mergedConversations = mergeWorkspaceConversationLists(
        remoteConversations,
        localConversations,
      ).slice(0, 100);

      const migrationResponse = await fetch(
        conversationCollectionUrl(projectId),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ conversations: mergedConversations }),
          signal: controller.signal,
        },
      );
      const migrationPayload = await readResponse(migrationResponse);
      if (!migrationResponse.ok) {
        throw new Error(
          responseError(
            migrationPayload,
            "Riwayat percakapan tidak dapat disimpan ke database.",
          ),
        );
      }
      if (!current) return;

      try {
        writeConversations(window.localStorage, projectId, mergedConversations);
        setHistoryOverride(null);
        setHistoryStorageError(false);
      } catch {
        setHistoryOverride({
          projectId,
          conversations: mergedConversations,
        });
        setHistoryStorageError(true);
      }

      const savedActiveId = readActiveConversationSnapshot(
        window.localStorage,
        projectId,
      );
      const restoredActiveId = mergedConversations.some(
        (conversation) => conversation.id === savedActiveId,
      )
        ? savedActiveId
        : (mergedConversations[0]?.id ?? null);
      setActiveConversationId(restoredActiveId);
      setConversationHistorySnapshot({
        projectId,
        status: "ready",
        error: null,
      });
      setHistoryActionError(null);
    })().catch((cause: unknown) => {
      if (!current || controller.signal.aborted) return;
      setConversationHistorySnapshot({
        projectId,
        status: "error",
        error:
          cause instanceof Error
            ? cause.message
            : "Riwayat percakapan tidak dapat dimuat.",
      });
    });

    return () => {
      current = false;
      controller.abort();
    };
  }, [activeProjectId, historyReloadKey, setActiveConversationId]);

  function queueConversationSave(
    projectId: string,
    conversation: WorkspaceConversation,
  ): Promise<void> {
    const key = `${projectId}:${conversation.id}`;
    const previous = conversationWriteQueueRef.current.get(key);
    const operation = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (deletedConversationIdsRef.current.has(key)) return;
        const response = await fetch(
          conversationRecordUrl(projectId, conversation.id),
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(conversation),
          },
        );
        const payload = await readResponse(response);
        if (!response.ok) {
          throw new Error(
            responseError(
              payload,
              "Riwayat percakapan tidak dapat disimpan ke database.",
            ),
          );
        }
        if (activeProjectId === projectId) {
          setConversationHistorySnapshot({
            projectId,
            status: "ready",
            error: null,
          });
        }
      })
      .catch((cause: unknown) => {
        if (
          activeProjectId === projectId &&
          !deletedConversationIdsRef.current.has(key)
        ) {
          setConversationHistorySnapshot({
            projectId,
            status: "error",
            error:
              cause instanceof Error
                ? cause.message
                : "Riwayat percakapan tidak dapat disimpan ke database.",
          });
        }
        throw cause;
      });
    const tracked = operation.finally(() => {
      if (conversationWriteQueueRef.current.get(key) === tracked) {
        conversationWriteQueueRef.current.delete(key);
      }
    });
    conversationWriteQueueRef.current.set(key, tracked);
    return tracked;
  }

  async function commitConversation(
    conversation: WorkspaceConversation,
    projectId = activeProjectId,
  ): Promise<boolean> {
    if (!projectId) return false;
    const stored = readConversations(window.localStorage, projectId);
    const current =
      historyOverride?.projectId === projectId
        ? mergeWorkspaceConversationLists(stored, historyOverride.conversations)
        : stored;
    const currentConversation = current.find(
      (item) => item.id === conversation.id,
    );
    const mergedConversation = mergeWorkspaceConversationTurns(
      currentConversation ?? null,
      conversation,
    );
    const exists = current.some((item) => item.id === conversation.id);
    const next = exists
      ? current.map((item) =>
          item.id === conversation.id ? mergedConversation : item,
        )
      : [mergedConversation, ...current];
    const sorted = next.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
    try {
      writeConversations(window.localStorage, projectId, sorted);
      if (projectId === activeProjectId) {
        setHistoryOverride(null);
        setHistoryStorageError(false);
      }
    } catch {
      if (projectId === activeProjectId) {
        setHistoryOverride({
          projectId,
          conversations: sorted,
        });
        setHistoryStorageError(true);
      }
    }
    if (projectId === activeProjectId) {
      setActiveConversationId(conversation.id);
      setHistoryOpen(false);
    }
    try {
      await queueConversationSave(projectId, mergedConversation);
      return true;
    } catch {
      return false;
    }
  }

  function updateTurn(
    conversationId: string,
    turnId: string,
    update: Partial<WorkspaceTurn>,
    projectId = activeProjectId,
  ): Promise<boolean> {
    if (!projectId) return Promise.resolve(false);
    const updatedAt = new Date().toISOString();
    const stored = readConversations(window.localStorage, projectId);
    const current =
      historyOverride?.projectId === projectId
        ? mergeWorkspaceConversationLists(stored, historyOverride.conversations)
        : stored;
    const currentTurn = current
      .find((conversation) => conversation.id === conversationId)
      ?.turns.find((turn) => turn.id === turnId);
    if (!currentTurn) return Promise.resolve(false);
    const updateKeys = Object.keys(update) as (keyof WorkspaceTurn)[];
    if (updateKeys.every((key) => Object.is(currentTurn[key], update[key]))) {
      return Promise.resolve(true);
    }
    const updated = current.map((conversation) =>
      conversation.id === conversationId
        ? {
            ...conversation,
            updatedAt,
            turns: conversation.turns.map((turn) =>
              turn.id === turnId ? { ...turn, ...update, updatedAt } : turn,
            ),
          }
        : conversation,
    );
    try {
      writeConversations(window.localStorage, projectId, updated);
      if (projectId === activeProjectId) {
        setHistoryOverride(null);
        setHistoryStorageError(false);
      }
    } catch {
      if (projectId === activeProjectId) {
        setHistoryOverride({ projectId, conversations: updated });
        setHistoryStorageError(true);
      }
    }
    const updatedConversation = updated.find(
      (conversation) => conversation.id === conversationId,
    );
    if (!updatedConversation) return Promise.resolve(false);
    return queueConversationSave(projectId, updatedConversation)
      .then(() => true)
      .catch(() => false);
  }

  function updatePreference(value: WorkspacePreference) {
    if (activeConversation) {
      commitConversation({
        ...activeConversation,
        preference: value,
        updatedAt: new Date().toISOString(),
      });
    } else {
      setNewConversationSettings({
        projectId: activeProjectId,
        preference: value,
        reasoningEffort: pendingSettings.reasoningEffort,
        reasoningEffortMode: pendingSettings.reasoningEffortMode,
        retrievalStrategy: selectedRetrievalStrategy,
        sourceIds: selectedSourceIds,
      });
    }
  }

  function updateThinkingEffort(value: string) {
    const mode = value === "auto" ? "auto" : "selected";
    const effort = mode === "auto" ? null : value || null;
    if (activeConversation) {
      commitConversation({
        ...activeConversation,
        reasoningEffort: effort,
        reasoningEffortMode: mode,
        updatedAt: new Date().toISOString(),
      });
    } else {
      setNewConversationSettings({
        projectId: activeProjectId,
        preference,
        reasoningEffort: effort,
        reasoningEffortMode: mode,
        retrievalStrategy: selectedRetrievalStrategy,
        sourceIds: selectedSourceIds,
      });
    }
  }

  function updateRetrievalStrategy(value: string) {
    if (
      value !== "auto" &&
      value !== "lexical" &&
      value !== "hybrid" &&
      value !== "graph" &&
      value !== "full_context"
    ) {
      return;
    }
    const strategy: WorkspaceRetrievalStrategy = value;
    if (activeConversation) {
      commitConversation({
        ...activeConversation,
        retrievalStrategy: strategy,
        updatedAt: new Date().toISOString(),
      });
    } else {
      setNewConversationSettings({
        projectId: activeProjectId,
        preference,
        reasoningEffort: pendingSettings.reasoningEffort,
        reasoningEffortMode: pendingSettings.reasoningEffortMode,
        retrievalStrategy: strategy,
        sourceIds: selectedSourceIds,
      });
    }
  }

  function updateSources(sourceIds: string[], toggledSource?: KnowledgeSource) {
    const uniqueSourceIds = [...new Set(sourceIds)];
    const validation = validateConversationSourceSelection(
      uniqueSourceIds,
      sources,
      sourceSnapshotState,
    );
    if (validation.issues.length) {
      const limitIssue = validation.issues.find(
        (issue) => issue.reason === WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE,
      );
      setSendError(
        limitIssue?.reason ??
          "Pilihan sumber yang belum siap tidak disimpan. Hapus pilihan bermasalah atau muat ulang daftar sumber.",
      );
      return;
    }
    const unique = validation.allowedSourceIds;
    setSendError(null);
    if (activeProjectId) {
      const selectedIds = new Set(unique);
      setSourceSnapshot((previous) => {
        const existing =
          previous?.projectId === activeProjectId ? previous.sources : [];
        const retained = existing.filter((source) =>
          selectedIds.has(source.id),
        );
        const selectedRecord =
          toggledSource && selectedIds.has(toggledSource.id)
            ? [toggledSource]
            : [];
        return {
          projectId: activeProjectId,
          sourceIdsKey: JSON.stringify([...selectedIds].sort()),
          lookupIdsKey: null,
          sources: mergeKnowledgeSources(retained, selectedRecord),
          error: null,
          loading: false,
        };
      });
    }
    if (activeConversation) {
      commitConversation({
        ...activeConversation,
        sourceIds: unique,
        updatedAt: new Date().toISOString(),
      });
    } else {
      setNewConversationSettings({
        projectId: activeProjectId,
        preference,
        reasoningEffort: pendingSettings.reasoningEffort,
        reasoningEffortMode: pendingSettings.reasoningEffortMode,
        retrievalStrategy: selectedRetrievalStrategy,
        sourceIds: unique,
      });
    }
  }

  function startNewConversation() {
    if (!activeProjectId || conversationHistoryStatus !== "ready") return;
    const conversation = newConversation("balanced", []);
    setNewConversationSettings({
      projectId: activeProjectId,
      preference: "balanced",
      reasoningEffort: null,
      reasoningEffortMode: "selected",
      retrievalStrategy: "auto",
      sourceIds: [],
    });
    void commitConversation(conversation);
    updateDraft("");
    setSendError(null);
    setConversationRunError(null);
  }

  async function deleteConversation(conversation: WorkspaceConversation) {
    const projectId = activeProjectId;
    if (!projectId || conversationHistoryStatus !== "ready") return;
    const confirmed = window.confirm(
      `Hapus “${conversation.title}” beserta pesan, versi pertanyaan, dan riwayat aktivitasnya? Tindakan ini tidak dapat dibatalkan.`,
    );
    if (!confirmed) return;

    const key = `${projectId}:${conversation.id}`;
    deletedConversationIdsRef.current.add(key);
    setDeletingConversationId(conversation.id);
    setHistoryActionError(null);
    setConversationHistorySnapshot({
      projectId,
      status: "loading",
      error: null,
    });
    try {
      await conversationWriteQueueRef.current.get(key)?.catch(() => undefined);
      const response = await fetch(
        conversationRecordUrl(projectId, conversation.id),
        { method: "DELETE" },
      );
      if (response.status === 409) {
        const payload = await readResponse(response);
        deletedConversationIdsRef.current.delete(key);
        setHistoryActionError(
          responseError(payload, "Percakapan belum dapat dihapus."),
        );
        setConversationHistorySnapshot({
          projectId,
          status: "ready",
          error: null,
        });
        return;
      }
      if (!response.ok) {
        const payload = await readResponse(response);
        throw new Error(
          responseError(payload, "Percakapan tidak dapat dihapus."),
        );
      }

      const stored = readConversations(window.localStorage, projectId);
      const current =
        historyOverride?.projectId === projectId
          ? mergeWorkspaceConversationLists(
              stored,
              historyOverride.conversations,
            )
          : stored;
      const remaining = current.filter((item) => item.id !== conversation.id);
      try {
        writeConversations(window.localStorage, projectId, remaining);
        setHistoryOverride(null);
        setHistoryStorageError(false);
      } catch {
        setHistoryOverride({ projectId, conversations: remaining });
        setHistoryStorageError(true);
      }

      if (activeConversationId === conversation.id) {
        setActiveConversationId(null);
        updateDraft("");
        setSendError(null);
        setConversationRunError(null);
      }
      setConversationHistorySnapshot({
        projectId,
        status: "ready",
        error: null,
      });
    } catch (cause) {
      setConversationHistorySnapshot({
        projectId,
        status: "error",
        error:
          cause instanceof Error
            ? cause.message
            : "Percakapan tidak dapat dihapus.",
      });
    } finally {
      setDeletingConversationId(null);
    }
  }

  function selectConversation(conversation: WorkspaceConversation) {
    setActiveConversationId(conversation.id);
    setHistoryOpen(false);
    setSendError(null);
    setConversationRunError(null);
    setHistoryActionError(null);
  }

  async function refreshSourcesForSend(
    projectId: string,
    sourceIds: readonly string[],
  ) {
    const uniqueSourceIds = [...new Set(sourceIds)];
    const sourceIdsKey = JSON.stringify([...uniqueSourceIds].sort());
    const selectedIds = new Set(uniqueSourceIds);
    setSourceSnapshot((previous) => ({
      projectId,
      sourceIdsKey,
      lookupIdsKey: null,
      sources:
        previous?.projectId === projectId
          ? previous.sources.filter((source) => selectedIds.has(source.id))
          : [],
      error: null,
      loading: true,
    }));
    try {
      const { sources: latestSources, missingIds } =
        await fetchKnowledgeSourceSummariesByIds(projectId, sourceIds);
      const resolvedSources = [
        ...latestSources,
        ...missingIds.map(unavailableKnowledgeSource),
      ];
      setSourceSnapshot({
        projectId,
        sourceIdsKey,
        lookupIdsKey: null,
        sources: resolvedSources,
        error: null,
        loading: false,
      });
      return resolvedSources;
    } catch (cause) {
      const detail =
        cause instanceof Error
          ? cause.message
          : "Daftar sumber tidak dapat diverifikasi.";
      setSourceSnapshot((previous) => ({
        projectId,
        sourceIdsKey,
        lookupIdsKey: null,
        sources:
          previous?.projectId === projectId
            ? previous.sources.filter((source) => selectedIds.has(source.id))
            : [],
        error: detail,
        loading: false,
      }));
      throw new Error(
        `Izin sumber terbaru tidak dapat diverifikasi. Dokumen tidak dikirim. Periksa pilihan sumber lalu coba lagi.`,
      );
    }
  }

  async function cancelConversationRun(turn: WorkspaceTurn) {
    if (
      !activeProjectId ||
      !activeConversation ||
      !turn.runId ||
      !["queued", "running", "cancel_requested"].includes(turn.status)
    ) {
      return;
    }
    const conversationId = activeConversation.id;
    setCancelingTurnId(turn.id);
    setConversationRunError(null);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(activeProjectId)}/runs/${encodeURIComponent(turn.runId)}/cancel`,
        { method: "POST", cache: "no-store" },
      );
      const payload = await readResponse(response);
      const status = typeof payload.status === "string" ? payload.status : null;
      if (!response.ok || !status) {
        throw new Error(
          responseError(payload, "Permintaan tidak dapat dibatalkan."),
        );
      }
      updateTurn(conversationId, turn.id, { status });
      if (payload.canceled !== true && isConversationTurnBlocking(status)) {
        setConversationRunError(
          "Proses masih berjalan. Periksa statusnya atau coba batalkan kembali.",
        );
      }
    } catch (cause) {
      setConversationRunError(
        cause instanceof Error
          ? cause.message
          : "Pembatalan gagal. Periksa status permintaan sebelum melanjutkan.",
      );
    } finally {
      setCancelingTurnId(null);
    }
  }

  async function retryPausedRun(conversationId: string, turn: WorkspaceTurn) {
    if (
      !activeProjectId ||
      !turn.runId ||
      !turn.status.startsWith("paused_") ||
      retryingTurnId === turn.id
    ) {
      return;
    }
    const projectId = activeProjectId;
    setRetryingTurnId(turn.id);
    setConversationRunError(null);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(turn.runId)}/retry`,
        { method: "POST", cache: "no-store" },
      );
      const payload = await readResponse(response);
      const status = typeof payload.status === "string" ? payload.status : null;
      if (!response.ok || !status) {
        throw new Error(
          responseError(
            payload,
            "Permintaan yang dijeda belum dapat dicoba lagi.",
          ),
        );
      }
      await updateTurn(conversationId, turn.id, { status }, projectId);
      if (isConversationTurnBlocking(status)) return;
      updateDraft(turn.userText);
      if (payload.verified === false) {
        setConversationRunError(
          "Koneksi model optimasi belum dapat dipastikan. Pesan dikembalikan ke kotak ketik. Periksa Pengaturan, lalu kirim lagi.",
        );
        return;
      }
      autoSubmitAfterRetryRef.current = true;
    } catch (cause) {
      setConversationRunError(
        cause instanceof Error
          ? cause.message
          : "Permintaan yang dijeda belum dapat dicoba lagi.",
      );
    } finally {
      setRetryingTurnId((current) => (current === turn.id ? null : current));
    }
  }

  async function submitMessage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submittedDraftRevision = draftRevisionRef.current;
    const userText = draft.trim();
    if (
      !userText ||
      !activeProjectId ||
      savingTarget ||
      !optimizerReady ||
      !codexTargetReady ||
      sendingRef.current
    )
      return;
    if (userText.length > MAX_WORKSPACE_MESSAGE_CHARACTERS) {
      setSendError(
        "Pesan dibatasi " +
          MAX_WORKSPACE_MESSAGE_CHARACTERS.toLocaleString("id-ID") +
          " karakter.",
      );
      return;
    }
    if (conversationHistoryStatus !== "ready") {
      setSendError(
        conversationHistoryStatus === "loading"
          ? "Tunggu sampai riwayat percakapan selesai dimuat sebelum mengirim."
          : (conversationHistoryError ??
              "Riwayat percakapan tidak tersedia. Muat ulang riwayat sebelum mengirim."),
      );
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setConversationRunError(null);
    let conversationWithTurn: WorkspaceConversation | null = null;
    let turnId: string | null = null;
    const sendFailureContext: {
      conversationWithTurn: WorkspaceConversation | null;
      turnId: string | null;
    } = { conversationWithTurn: null, turnId: null };
    let pendingRunRequest: WorkspaceRunCreateRequest | null = null;
    let runPostStarted = false;
    let runCreationConfirmedAbsent = false;

    try {
      const lockResult = await withWorkspaceSendLock(
        activeProjectId,
        async (lock) => {
          await lock.assertHeld();
          const latestConversations = readConversations(
            window.localStorage,
            activeProjectId,
          );
          const latestActiveId = readActiveConversationSnapshot(
            window.localStorage,
            activeProjectId,
          );
          const latestConversation = latestActiveId
            ? latestConversations.find((item) => item.id === latestActiveId)
            : null;
          const latestBlockingTurn = latestConversation?.turns.find((turn) =>
            isConversationTurnBlocking(turn.status, turn.followUpWithoutResult),
          );
          if (latestBlockingTurn) {
            setSendError(
              latestBlockingTurn.status === "interrupted_unknown" ||
                latestBlockingTurn.status === "run_creation_unconfirmed"
                ? "Periksa status pesan sebelumnya sebelum melanjutkan percakapan."
                : "Tunggu jawaban selesai atau batalkan permintaan sebelum mengirim pesan berikutnya.",
            );
            return;
          }

          const current =
            latestConversation ??
            (activeConversation?.id === latestActiveId
              ? activeConversation
              : null) ??
            newConversation(
              preference,
              selectedSourceIds,
              savedThinkingEffort,
              selectedThinkingEffortMode,
              selectedRetrievalStrategy,
            );
          const sourceIdsForRun = [...current.sourceIds];
          if (selectedSourceValidation.issues.length) {
            setSendError(
              sourceSelectionLimitExceeded
                ? WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE
                : "Pilihan sumber belum siap digunakan. Hapus pilihan bermasalah sebelum mengirim.",
            );
            return;
          }
          if (sourceIdsForRun.length) {
            const latestSources = await refreshSourcesForSend(
              activeProjectId,
              sourceIdsForRun,
            );
            await lock.assertHeld();
            const latestValidation = validateConversationSourceSelection(
              sourceIdsForRun,
              latestSources,
              "ready",
            );
            if (latestValidation.issues.length) {
              setSendError(
                latestValidation.issues.some(
                  (issue) =>
                    issue.reason === WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE,
                )
                  ? WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE
                  : "Status salah satu sumber berubah. Pesan belum dikirim. Hapus pilihan bermasalah lalu coba lagi.",
              );
              return;
            }
          }

          const previousPromptTurn = [...current.turns]
            .reverse()
            .find((turn) => turn.promptId && turn.promptVersionId);
          const promptId = previousPromptTurn?.promptId ?? current.promptId;
          const parentVersionId =
            previousPromptTurn?.promptVersionId ?? current.promptVersionId;
          const promptText = buildConversationPrompt({
            preference: current.preference ?? preference,
            priorTurns: current.turns,
            currentMessage: userText,
          });
          const createdAt = new Date().toISOString();
          turnId = createBrowserUuid();
          const turn: WorkspaceTurn = {
            id: turnId,
            userText,
            assistantText: null,
            runId: null,
            status: "preparing",
            promptId: null,
            promptVersionId: null,
            promptText,
            targetProvider: mainTarget,
            provider: optimizerSelection?.provider ?? null,
            requestedModel: optimizerSelection?.model ?? null,
            runCreateRequest: null,
            sourceIds: sourceIdsForRun,
            createdAt,
            updatedAt: createdAt,
          };
          conversationWithTurn = {
            ...current,
            title:
              current.turns.length === 0 && current.title === "Percakapan baru"
                ? shortText(userText, 52)
                : current.title,
            updatedAt: createdAt,
            sourceIds: sourceIdsForRun,
            turns: [...current.turns, turn],
          };
          sendFailureContext.conversationWithTurn = conversationWithTurn;
          sendFailureContext.turnId = turnId;
          await lock.assertHeld();
          if (!(await commitConversation(conversationWithTurn))) {
            throw new Error(
              "Pesan belum dikirim karena riwayat tidak dapat disimpan ke database.",
            );
          }
          if (draftRevisionRef.current === submittedDraftRevision) {
            updateDraft("");
          }

          await lock.assertHeld();
          const promptResponse = await fetch(
            "/api/projects/" +
              encodeURIComponent(activeProjectId) +
              "/workspace/prompts",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                promptId,
                name:
                  current.title === "Percakapan baru"
                    ? shortText(userText, 120)
                    : current.title,
                text: promptText,
                parentVersionId,
              }),
            },
          );
          const promptPayload = await readResponse(promptResponse);
          const savedPrompt = isRecord(promptPayload.prompt)
            ? promptPayload.prompt
            : null;
          if (
            !promptResponse.ok ||
            !savedPrompt ||
            typeof savedPrompt.id !== "string" ||
            typeof savedPrompt.versionId !== "string"
          ) {
            throw new Error(
              responseError(
                promptPayload,
                "Snapshot prompt percakapan tidak dapat disimpan.",
              ),
            );
          }
          await lock.assertHeld();

          const updatedTurn: WorkspaceTurn = {
            ...turn,
            status: "creating_run",
            promptId: savedPrompt.id,
            promptVersionId: savedPrompt.versionId,
          };
          const updatedConversation: WorkspaceConversation = {
            ...conversationWithTurn,
            promptId: savedPrompt.id,
            promptVersionId: savedPrompt.versionId,
            turns: conversationWithTurn.turns.map((item) =>
              item.id === turnId ? updatedTurn : item,
            ),
          };
          if (!(await commitConversation(updatedConversation))) {
            throw new Error(
              "Prompt belum dijalankan karena riwayat tidak dapat disimpan ke database.",
            );
          }
          const targetReasoningEffort =
            selectedThinkingEffortMode !== "auto" && selectedThinkingEffort
              ? selectedThinkingEffort
              : selectedThinkingEffortMode === "auto"
                ? null
                : (defaultThinkingEffort ?? null);
          pendingRunRequest = {
            projectId: activeProjectId,
            promptVersionId: savedPrompt.versionId,
            provider: optimizerSelection!.provider,
            requestedModel: optimizerSelection!.model,
            purpose: "optimizer",
            intent: "workspace_chat",
            idempotencyKey: createBrowserUuid(),
            retrieval: {
              strategy: current.retrievalStrategy ?? "auto",
              sourceIds: sourceIdsForRun,
            },
            workspaceChat: {
              format: "promptlab-workspace-chat-v1",
              target: codexTargetReady
                ? {
                    provider: mainTarget,
                    requestedModel: codexTarget!.requestedModel!,
                    reasoningEffort: targetReasoningEffort,
                    reasoningEffortMode: selectedThinkingEffortMode,
                  }
                : null,
            },
          };
          await lock.assertHeld();
          if (
            !(await updateTurn(updatedConversation.id, turnId, {
              status: "run_creation_unconfirmed",
              runCreateRequest: pendingRunRequest,
            }))
          ) {
            throw new Error(
              "Run belum dibuat karena status percakapan gagal disimpan.",
            );
          }
          await lock.assertHeld();
          runPostStarted = true;
          const runResponse = await fetch(
            "/api/projects/" + encodeURIComponent(activeProjectId) + "/runs",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(pendingRunRequest),
            },
          );
          const runPayload = await readResponse(runResponse);
          await lock.assertHeld();
          const createdRun = isRecord(runPayload.run) ? runPayload.run : null;
          if (!runResponse.ok || typeof createdRun?.id !== "string") {
            if (
              sourceIdsForRun.length &&
              (runPayload.error === "RETRIEVAL_SOURCE_PERMISSION_REQUIRED" ||
                runPayload.error === "RETRIEVAL_SOURCE_NOT_FOUND")
            ) {
              await refreshSourcesForSend(
                activeProjectId,
                sourceIdsForRun,
              ).catch(() => undefined);
            }
            if (
              !runResponse.ok &&
              runResponse.status >= 400 &&
              runResponse.status < 500 &&
              runPayload.error !== "IDEMPOTENCY_KEY_CONFLICT"
            ) {
              runCreationConfirmedAbsent = true;
            }
            throw new Error(
              responseError(runPayload, "Run tidak dapat dibuat."),
            );
          }
          if (
            !(await updateTurn(updatedConversation.id, turnId, {
              runId: createdRun.id,
              status:
                typeof createdRun.status === "string"
                  ? createdRun.status
                  : "created",
              runCreateRequest: null,
            }))
          ) {
            throw new Error(
              "Pesan sudah dikirim, tetapi belum tersimpan di riwayat. Periksa aktivitas sebelum mengirim ulang.",
            );
          }
        },
      );
      if (!lockResult.acquired) {
        setSendError(
          lockResult.reason === "busy"
            ? "Workspace sedang mengirim pesan di tab lain. Tunggu, lalu periksa riwayat percakapan."
            : "Browser tidak dapat mengunci Workspace lintas-tab. Pastikan IndexedDB diizinkan atau buka PromptLab melalui HTTPS. Pesan belum dikirim.",
        );
      }
    } catch (cause) {
      if (
        sendFailureContext.conversationWithTurn &&
        sendFailureContext.turnId
      ) {
        void updateTurn(
          sendFailureContext.conversationWithTurn.id,
          sendFailureContext.turnId,
          {
            status:
              runPostStarted && !runCreationConfirmedAbsent
                ? "run_creation_unconfirmed"
                : "preparation_failed",
            runCreateRequest:
              runPostStarted && !runCreationConfirmedAbsent
                ? pendingRunRequest
                : null,
          },
        );
      }
      setSendError(
        cause instanceof Error ? cause.message : "Pesan tidak dapat dikirim.",
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
      composerRef.current?.querySelector("textarea")?.focus();
    }
  }

  async function reconcilePendingRun(
    conversationId: string,
    turn: WorkspaceTurn,
  ) {
    const runRequest = turn.runCreateRequest;
    if (
      !runRequest ||
      runRequest.projectId !== activeProjectId ||
      reconcilingTurnId === turn.id
    ) {
      return;
    }
    setReconcilingTurnId(turn.id);
    setConversationRunError(null);
    try {
      const runsUrl =
        "/api/projects/" + encodeURIComponent(runRequest.projectId) + "/runs";
      let response = await fetch(
        runsUrl +
          "?idempotencyKey=" +
          encodeURIComponent(runRequest.idempotencyKey),
        { cache: "no-store" },
      );
      let payload = await readResponse(response);
      if (response.status === 404 && payload.error === "RUN_NOT_FOUND") {
        response = await fetch(runsUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(runRequest),
        });
        payload = await readResponse(response);
      }
      const run = isRecord(payload.run) ? payload.run : null;
      if (!response.ok || typeof run?.id !== "string") {
        throw new Error(
          responseError(
            payload,
            "Status pesan belum diketahui. Periksa kembali nanti.",
          ),
        );
      }
      updateTurn(
        conversationId,
        turn.id,
        {
          runId: run.id,
          status: typeof run.status === "string" ? run.status : "created",
          runCreateRequest: null,
        },
        runRequest.projectId,
      );
    } catch (cause) {
      if (activeProjectId === runRequest.projectId) {
        setConversationRunError(
          cause instanceof Error
            ? cause.message
            : "Status pesan belum diketahui.",
        );
      }
    } finally {
      setReconcilingTurnId((current) => (current === turn.id ? null : current));
    }
  }

  function continueWithoutRunResult(
    conversationId: string,
    turn: WorkspaceTurn,
  ) {
    if (
      !activeProjectId ||
      turn.status !== "interrupted_unknown" ||
      turn.followUpWithoutResult
    ) {
      return;
    }

    const projectId = activeProjectId;
    setConversationRunError(null);
    const save = updateTurn(
      conversationId,
      turn.id,
      { followUpWithoutResult: true },
      projectId,
    );
    composerRef.current?.querySelector("textarea")?.focus();
    void save.then((saved) => {
      if (saved || activeProjectId !== projectId) return;
      setConversationRunError(
        "Pilihan melanjutkan sudah diterapkan di Workspace ini, tetapi riwayat belum tersinkron ke server. Periksa koneksi sebelum membuka percakapan di perangkat lain.",
      );
    });
  }

  const blockingTurnMessage = !blockingTurn
    ? null
    : retryingTurnId === blockingTurn.id
      ? "Memeriksa koneksi sebelum mencoba lagi."
      : blockingTurn.status === "interrupted_unknown"
        ? "Jawaban belum dapat dipastikan. Anda bisa melanjutkan tanpa mengirim ulang pesan lama."
        : blockingTurn.status === "run_creation_unconfirmed"
          ? "Pesan mungkin sudah diterima. Periksa statusnya sebelum mengirim lagi."
          : blockingTurn.status.startsWith("paused_")
            ? "Proses dijeda. Periksa penyebabnya di percakapan sebelum mengirim ulang pesan."
            : blockingTurn.status === "cancel_requested"
              ? "Menunggu konfirmasi pembatalan."
              : "Pesan berikutnya bisa dikirim setelah jawaban selesai.";
  useEffect(() => {
    if (!autoSubmitAfterRetryRef.current || !draft.trim() || sending) return;
    autoSubmitAfterRetryRef.current = false;
    composerRef.current?.requestSubmit();
  }, [draft, sending]);

  // A run paused moments ago (for example right after a gateway change) is
  // retried once automatically. Older paused runs wait for the button so an
  // old message is never resent by surprise.
  useEffect(() => {
    if (
      !activeConversation ||
      !blockingTurn?.runId ||
      !blockingTurn.status.startsWith("paused_") ||
      autoRetriedTurnIdsRef.current.has(blockingTurn.id) ||
      !isRecentPause(blockingTurn)
    ) {
      return;
    }
    autoRetriedTurnIdsRef.current.add(blockingTurn.id);
    void retryPausedRun(activeConversation.id, blockingTurn);
    // retryPausedRun reads current state; the turn id guards repeats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConversation?.id, blockingTurn?.id, blockingTurn?.status]);

  const sortedConversations = [...conversations].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  const normalizedConversationSearch = conversationSearch
    .trim()
    .toLocaleLowerCase("id-ID");
  const filteredConversations = sortedConversations.filter((conversation) => {
    if (!normalizedConversationSearch) return true;
    return (
      conversation.title
        .toLocaleLowerCase("id-ID")
        .includes(normalizedConversationSearch) ||
      conversation.turns.some((turn) =>
        turn.userText
          .toLocaleLowerCase("id-ID")
          .includes(normalizedConversationSearch),
      )
    );
  });
  const pinKey = pinStorageKey(activeProjectId);
  const storedPins = useSyncExternalStore(
    subscribePins,
    () => {
      try {
        return localStorage.getItem(pinKey);
      } catch {
        return null;
      }
    },
    () => null,
  );
  const pinned = useMemo(() => parsePins(storedPins), [storedPins]);
  function togglePin(id: string) {
    const next = new Set(pinned);
    if (!next.delete(id)) next.add(id);
    try {
      localStorage.setItem(pinKey, JSON.stringify([...next]));
      window.dispatchEvent(new Event(PINS_EVENT));
    } catch {
      setHistoryActionError("Sematan tidak dapat disimpan di peramban ini.");
    }
  }
  const conversationGroups = groupConversations(filteredConversations, pinned);
  const unavailableSources = sources.filter(
    (source) => !source.deleted && (!source.eligible || !source.versionId),
  );
  const selectedSourceChips = selectedSourceIds
    .map((sourceId) => sources.find((source) => source.id === sourceId))
    .filter((source): source is (typeof sources)[number] => Boolean(source));
  const isEmptyChat =
    Boolean(activeProjectId) &&
    conversationHistoryStatus === "ready" &&
    !activeConversation?.turns.length;

  function openSourceContext() {
    setContextPanelOpen(true);
    window.requestAnimationFrame(() =>
      document
        .getElementById("workspace-context-sources")
        ?.scrollIntoView({ block: "start" }),
    );
  }

  const composerDisabled =
    savingTarget ||
    !activeProjectId ||
    conversationHistoryStatus !== "ready" ||
    sending ||
    Boolean(blockingTurn) ||
    !optimizerReady ||
    !codexTargetReady ||
    selectedSourceValidation.issues.length > 0;

  async function onLocalSourceImported(sourceId?: string) {
    if (!activeProjectId) return;
    if (!sourceId) {
      await refreshSourcesForSend(activeProjectId, selectedSourceIds);
      return;
    }
    const nextIds = [...new Set([...selectedSourceIds, sourceId])];
    const latestSources = await refreshSourcesForSend(activeProjectId, nextIds);
    const validation = validateConversationSourceSelection(
      nextIds,
      latestSources,
      "ready",
    );
    if (validation.issues.length) {
      setSendError(
        "File sudah diimpor, tetapi status sumber belum siap. Pilih sumber secara manual setelah daftar dimuat ulang.",
      );
      return;
    }
    const now = new Date().toISOString();
    if (activeConversation) {
      commitConversation({
        ...activeConversation,
        sourceIds: validation.allowedSourceIds,
        updatedAt: now,
      });
    } else {
      setNewConversationSettings({
        projectId: activeProjectId,
        preference,
        reasoningEffort: pendingSettings.reasoningEffort,
        reasoningEffortMode: pendingSettings.reasoningEffortMode,
        retrievalStrategy: selectedRetrievalStrategy,
        sourceIds: validation.allowedSourceIds,
      });
    }
  }

  return (
    <section className={styles.page} aria-label="Workspace">
      <div
        className={
          styles.layout + (contextPanelOpen ? " " + styles.contextVisible : "")
        }
        style={
          {
            "--context-width": `${contextResize.width}px`,
          } as CSSProperties
        }
      >
        {sidebarNewSlot
          ? createPortal(
              <button
                type="button"
                className="sidebar-new"
                onClick={startNewConversation}
                disabled={
                  !activeProjectId || conversationHistoryStatus !== "ready"
                }
              >
                <Plus aria-hidden="true" size={17} />
                <span className="nav-label">Percakapan baru</span>
              </button>,
              sidebarNewSlot,
            )
          : null}
        {sidebarSlot
          ? createPortal(
              <aside
                id="workspace-history"
                className={styles.historyPanel}
                aria-label="Riwayat percakapan"
              >
                <div className={styles.historyHeader}>
                  <div className={styles.historyTitle}>
                    Riwayat
                    <button
                      type="button"
                      aria-label={
                        showSearch ? "Tutup pencarian" : "Cari percakapan"
                      }
                      aria-expanded={showSearch}
                      onClick={() => {
                        setShowSearch(!showSearch);
                        setConversationSearch("");
                      }}
                    >
                      {showSearch ? <X size={17} /> : <Search size={17} />}
                    </button>
                  </div>
                  {showSearch && (
                    <label
                      className={styles.historySearch}
                      htmlFor="conversation-search"
                    >
                      <Search aria-hidden="true" size={16} />
                      <span className="sr-only">Cari percakapan</span>
                      <input
                        autoFocus
                        id="conversation-search"
                        type="search"
                        value={conversationSearch}
                        placeholder="Cari judul atau pesan"
                        onChange={(event) =>
                          setConversationSearch(event.target.value)
                        }
                      />
                    </label>
                  )}
                </div>
                <div className={styles.historyList}>
                  {conversationHistoryStatus === "ready" &&
                  historyActionError ? (
                    <p className={styles.historyActionError} role="alert">
                      {historyActionError}
                    </p>
                  ) : null}
                  {conversationHistoryStatus === "loading" ? (
                    <p className={styles.historyLoading} role="status">
                      <LoaderCircle
                        className={styles.spin}
                        aria-hidden="true"
                        size={15}
                      />
                      Memuat riwayat percakapan…
                    </p>
                  ) : null}
                  {conversationHistoryStatus === "error" ? (
                    <div className={styles.historyError} role="alert">
                      <p>
                        {conversationHistoryError ??
                          "Riwayat percakapan tidak dapat dimuat."}
                      </p>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setConversationHistorySnapshot(null);
                          setHistoryReloadKey((value) => value + 1);
                        }}
                      >
                        Coba lagi
                      </Button>
                    </div>
                  ) : null}
                  {conversationHistoryStatus === "ready"
                    ? conversationGroups.map((group) =>
                        group.conversations.length ? (
                          <section
                            className={styles.historyGroup}
                            key={group.label}
                            aria-label={group.label}
                          >
                            <h2>{group.label}</h2>
                            {group.conversations.map((conversation) => (
                              <div
                                className={styles.historyItemRow}
                                key={conversation.id}
                              >
                                <button
                                  type="button"
                                  className={
                                    styles.historyItem +
                                    (conversation.id === activeConversationId
                                      ? " " + styles.historyItemActive
                                      : "")
                                  }
                                  aria-current={
                                    conversation.id === activeConversationId
                                      ? "page"
                                      : undefined
                                  }
                                  title={conversation.title}
                                  onClick={() =>
                                    selectConversation(conversation)
                                  }
                                >
                                  <span className={styles.historyItemCopy}>
                                    <strong>{conversation.title}</strong>
                                    <small>
                                      {shortText(
                                        conversation.turns.at(-1)?.userText ??
                                          "Belum ada pesan",
                                        58,
                                      )}
                                    </small>
                                  </span>
                                  <time dateTime={conversation.updatedAt}>
                                    {conversationTime(conversation.updatedAt)}
                                  </time>
                                </button>
                                <details className={styles.historyActions}>
                                  <summary
                                    aria-label={`Tindakan untuk ${conversation.title}`}
                                    title="Tindakan percakapan"
                                  >
                                    <Ellipsis aria-hidden="true" size={17} />
                                  </summary>
                                  <div>
                                    <button
                                      type="button"
                                      className={styles.pin}
                                      onClick={(e) => {
                                        e.currentTarget
                                          .closest("details")
                                          ?.removeAttribute("open");
                                        togglePin(conversation.id);
                                      }}
                                    >
                                      <Pin size={16} aria-hidden />
                                      {pinned.has(conversation.id)
                                        ? "Lepas sematan"
                                        : "Sematkan"}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingConversationId !== null}
                                      onClick={() =>
                                        void deleteConversation(conversation)
                                      }
                                    >
                                      {deletingConversationId ===
                                      conversation.id ? (
                                        <LoaderCircle
                                          className={styles.spin}
                                          aria-hidden="true"
                                          size={15}
                                        />
                                      ) : (
                                        <Trash2 aria-hidden="true" size={15} />
                                      )}
                                      Hapus percakapan
                                    </button>
                                  </div>
                                </details>
                              </div>
                            ))}
                          </section>
                        ) : null,
                      )
                    : null}
                  {conversationHistoryStatus === "ready" &&
                  !sortedConversations.length ? (
                    <p className={styles.historyEmpty}>Belum ada percakapan.</p>
                  ) : null}
                  {conversationHistoryStatus === "ready" &&
                  sortedConversations.length > 0 &&
                  !filteredConversations.length ? (
                    <p className={styles.historyEmpty}>
                      Tidak ada percakapan yang cocok dengan pencarian.
                    </p>
                  ) : null}
                </div>
              </aside>,
              sidebarSlot,
            )
          : null}

        <div className={styles.chatPanel} data-testid="workspace-chat-panel">
          <header className={styles.chatHeader}>
            <h1 id="workspace-title" className="sr-only">
              {activeConversation?.title ?? "Workspace"}
            </h1>
            <div className={styles.chatHeaderActions}>
              <button
                type="button"
                className={styles.mobileHistoryButton}
                aria-label="Buka navigasi dan riwayat"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(!historyOpen)}
              >
                <MenuIcon size={20} />
              </button>
              <label className={styles.targetPicker}>
                <select
                  aria-label="Model utama proyek"
                  value={currentProviderSnapshot ? mainTarget : ""}
                  disabled={
                    !activeProjectId ||
                    savingTarget ||
                    sending ||
                    Boolean(blockingTurn) ||
                    !currentProviderSnapshot
                  }
                  onChange={(e) =>
                    void switchTarget(
                      mainTargetProviderOf({
                        mainTargetProvider: e.target.value,
                      }),
                    )
                  }
                >
                  {!currentProviderSnapshot && <option value="">Memuat</option>}
                  {(
                    ["vllm_local", "codex_app_server", "claude_cli"] as const
                  ).map((provider) => (
                    <option key={provider} value={provider}>
                      {mainTargetLabel(provider)}
                    </option>
                  ))}
                </select>
                <ChevronDown aria-hidden size={18} />
              </label>
              <span className={styles.readyBadge}>
                {!activeProjectId
                  ? "Pilih proyek"
                  : providerLoading
                    ? "Memuat"
                    : codexTargetReady && optimizerReady
                      ? "Siap"
                      : "Perlu pengaturan"}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                title="Konteks dan opsi lanjutan"
                aria-label="Konteks dan opsi lanjutan"
                aria-expanded={contextPanelOpen}
                aria-controls="workspace-context"
                onClick={() => setContextPanelOpen((open) => !open)}
              >
                <PanelRight aria-hidden="true" size={16} />
              </Button>
              <Link href="/settings" aria-label="Pengaturan proyek">
                <Settings2 size={18} />
              </Link>
            </div>
          </header>

          <div
            className={`${styles.chatBody}${isEmptyChat ? " " + styles.chatBodyEmpty : ""}`}
          >
            <div
              className={styles.messageScroll}
              data-testid="workspace-message-scroll"
            >
              {!activeProjectId ? (
                <div className={styles.emptyState}>
                  <h3>Pilih proyek untuk mulai</h3>
                  <p>
                    Pilih atau buat proyek di bagian atas untuk memulai
                    percakapan.
                  </p>
                </div>
              ) : null}

              {activeProjectId &&
              conversationHistoryStatus === "ready" &&
              !activeConversation?.turns.length ? (
                <div className={`${styles.emptyState} ${styles.emptyGreeting}`}>
                  <PromptLabMark />
                  <h3>Apa yang ingin kamu kerjakan?</h3>
                  <p>Pilih contoh untuk melihat langkah agen.</p>
                  <div className={styles.starters}>
                    {[
                      {
                        title: "Tulis dan uji kode",
                        icon: CodeXml,
                        text: "Buat fungsi Python untuk mencari bilangan terbesar kedua yang berbeda. Kembalikan None jika tidak ada.",
                      },
                      {
                        title: "Hubungkan dua sumber",
                        icon: BookOpen,
                        text: "Apa hubungan jadwal peluncuran dengan hasil uji proyek?",
                        sources: true,
                      },
                      {
                        title: "Tanya langsung",
                        icon: MessageSquareText,
                        text: "Jelaskan cara kerja Senopati.",
                      },
                    ].map(({ title, icon: Icon, text, sources }) => (
                      <button
                        type="button"
                        key={title}
                        onClick={() => {
                          updateDraft(text);
                          if (sources) openSourceContext();
                          else
                            document
                              .getElementById("workspace-message")
                              ?.focus();
                        }}
                      >
                        <Icon size={18} />
                        <strong>{title}</strong>
                        <small>
                          {sources ? "Pilih sumber yang boleh dibaca." : text}
                        </small>
                      </button>
                    ))}
                  </div>
                  {providerError ? (
                    <p className={styles.unavailableText} role="status">
                      Tidak dapat memeriksa koneksi model. Muat ulang halaman
                      atau periksa Pengaturan.
                    </p>
                  ) : null}
                </div>
              ) : null}

              {activeConversation?.turns.map((turn, turnIndex) => (
                <article className={styles.exchange} key={turn.id}>
                  <div className={styles.userMessage}>
                    <p className={styles.messageLabel}>Anda</p>
                    <WorkspaceMessage
                      className={styles.userText}
                      content={turn.userText}
                    />
                    <time dateTime={turn.createdAt}>
                      {formatDate(turn.createdAt)}
                    </time>
                  </div>

                  {turn.runId &&
                  activeProjectId &&
                  conversationHistoryStatus !== "loading" ? (
                    <WorkspaceRunResult
                      key={activeProjectId + ":" + turn.runId}
                      projectId={activeProjectId}
                      runId={turn.runId}
                      initialStatus={turn.status}
                      providerLabel={
                        turn.targetProvider
                          ? mainTargetLabel(turn.targetProvider)
                          : "Model utama"
                      }
                      focusOnMount={false}
                      chatPresentation
                      userPrompt={turn.userText}
                      initialAnswer={turn.assistantText}
                      conversationContextPrompts={activeConversation.turns
                        .slice(Math.max(0, turnIndex - 8), turnIndex)
                        .map((priorTurn) => priorTurn.userText)}
                      onCompleted={(assistantText) =>
                        updateTurn(activeConversation.id, turn.id, {
                          assistantText,
                          status: "succeeded",
                          followUpWithoutResult: false,
                        })
                      }
                      onStatusChange={(status) => {
                        const update: Partial<WorkspaceTurn> = { status };
                        if (
                          ["succeeded", "failed", "canceled"].includes(status)
                        )
                          update.followUpWithoutResult = false;
                        return updateTurn(
                          activeConversation.id,
                          turn.id,
                          update,
                        );
                      }}
                    />
                  ) : turn.runId && conversationHistoryStatus === "loading" ? (
                    <p
                      className={styles.pendingMessage}
                      role="status"
                      aria-live="polite"
                    >
                      Memuat jawaban tersimpan…
                    </p>
                  ) : turn.status === "preparing" ||
                    turn.status === "creating_run" ||
                    turn.status === "run_creation_unconfirmed" ? (
                    <p
                      className={styles.pendingMessage}
                      role="status"
                      aria-live="polite"
                    >
                      <LoaderCircle
                        className={styles.spin}
                        aria-hidden="true"
                        size={15}
                      />{" "}
                      {statusText(turn.status)}
                    </p>
                  ) : turn.status === "preparation_failed" ? (
                    <div className={styles.messageError} role="alert">
                      Pesan belum terkirim. Periksa keterangan di bawah kotak
                      pesan lalu coba lagi.
                    </div>
                  ) : turn.status === "canceled" ? (
                    <p className={styles.pendingMessage} role="status">
                      Permintaan dibatalkan. Anda dapat melanjutkan percakapan.
                    </p>
                  ) : null}
                  {turn.followUpWithoutResult ? (
                    <p className={styles.pendingMessage} role="status">
                      Anda melanjutkan tanpa jawaban untuk pesan ini. Hasilnya
                      belum dapat dipastikan.
                    </p>
                  ) : null}
                </article>
              ))}
            </div>

            {providerError && activeProjectId ? (
              <div className={styles.inlineUnavailable} role="status">
                <ShieldAlert aria-hidden="true" size={17} />
                <span>Status koneksi model tidak dapat dimuat.</span>
                <Button asChild variant="secondary" size="sm">
                  <Link href="/settings">
                    Buka Pengaturan
                    <ArrowUpRight aria-hidden="true" size={14} />
                  </Link>
                </Button>
              </div>
            ) : null}
            {!providerError &&
            !providerLoading &&
            activeProjectId &&
            (!optimizerReady || !codexTargetReady) ? (
              <div className={styles.inlineUnavailable} role="status">
                <ShieldAlert aria-hidden="true" size={17} />
                <span>
                  {!optimizerReady && !codexTargetReady
                    ? `Siapkan model optimasi dan ${mainName} untuk mulai.`
                    : !optimizerReady
                      ? "Periksa model optimasi di Pengaturan sebelum mengirim pesan."
                      : `${mainName} perlu terverifikasi untuk menjawab pesan.`}
                </span>
                {!optimizerReady ? (
                  <Button asChild variant="secondary" size="sm">
                    <Link href="/settings">
                      Atur model optimasi
                      <ArrowUpRight aria-hidden="true" size={14} />
                    </Link>
                  </Button>
                ) : null}
                {!codexTargetReady ? (
                  <Button asChild variant="secondary" size="sm">
                    <Link href="/settings">
                      Hubungkan {mainName}
                      <ArrowUpRight aria-hidden="true" size={14} />
                    </Link>
                  </Button>
                ) : null}
              </div>
            ) : null}

            {blockingTurn ? (
              <div
                className={styles.runGate}
                data-busy={[
                  "running",
                  "queued",
                  "creating_run",
                  "preparing",
                  "created",
                ].includes(blockingTurn.status)}
                role="status"
                aria-live="polite"
              >
                <p>{blockingTurnMessage}</p>
                {blockingTurn.status === "run_creation_unconfirmed" &&
                blockingTurn.runCreateRequest ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={reconcilingTurnId === blockingTurn.id}
                    onClick={() =>
                      void reconcilePendingRun(
                        activeConversation!.id,
                        blockingTurn,
                      )
                    }
                  >
                    {reconcilingTurnId === blockingTurn.id
                      ? "Memeriksa status"
                      : "Periksa status pesan"}
                  </Button>
                ) : null}
                {blockingTurn.runId &&
                blockingTurn.status.startsWith("paused_") ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={retryingTurnId === blockingTurn.id}
                    onClick={() =>
                      void retryPausedRun(activeConversation!.id, blockingTurn)
                    }
                  >
                    {retryingTurnId === blockingTurn.id
                      ? "Memeriksa kembali"
                      : "Verifikasi ulang dan kirim lagi"}
                  </Button>
                ) : null}
                {blockingTurn.runId &&
                ["queued", "running", "cancel_requested"].includes(
                  blockingTurn.status,
                ) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={cancelingTurnId === blockingTurn.id}
                    onClick={() => void cancelConversationRun(blockingTurn)}
                  >
                    {cancelingTurnId === blockingTurn.id
                      ? "Membatalkan permintaan"
                      : blockingTurn.status === "cancel_requested"
                        ? "Periksa pembatalan"
                        : "Batalkan permintaan"}
                  </Button>
                ) : null}
                {blockingTurn.runId &&
                blockingTurn.status === "interrupted_unknown" ? (
                  <Link
                    className="workspace-result-link"
                    href={
                      "/runs?run=" +
                      encodeURIComponent(blockingTurn.runId) +
                      (activeProjectId
                        ? "&project=" + encodeURIComponent(activeProjectId)
                        : "")
                    }
                  >
                    Lihat aktivitas
                  </Link>
                ) : null}
                {blockingTurn.status === "interrupted_unknown" ? (
                  <Button
                    type="button"
                    onClick={() =>
                      continueWithoutRunResult(
                        activeConversation!.id,
                        blockingTurn,
                      )
                    }
                  >
                    Lanjutkan tanpa jawaban
                  </Button>
                ) : null}
              </div>
            ) : null}
            {conversationRunError ? (
              <p className={styles.composerError} role="alert">
                {conversationRunError}
              </p>
            ) : null}

            <div className={styles.composerDock}>
              <form
                ref={composerRef}
                className={styles.composer}
                id="workspace-composer"
                onSubmit={(event) => void submitMessage(event)}
              >
                <label className="sr-only" htmlFor="workspace-message">
                  Pesan
                </label>
                {selectedSourceIds.length && !sourceError ? (
                  <p className={styles.composerHelp} role="status">
                    {sourceLoading
                      ? "Memeriksa izin dokumen yang dipilih."
                      : "Sumber pilihan akan dipakai setelah izin diverifikasi."}
                  </p>
                ) : null}
                {selectedSourceChips.length ? (
                  <div className={styles.sourceChips}>
                    {selectedSourceChips.map((source) => (
                      <span className={styles.chip} key={source.id}>
                        <span>{source.displayName}</span>
                        <button
                          type="button"
                          className={styles.chipRemove}
                          aria-label={`Lepas ${source.displayName}`}
                          disabled={
                            sending ||
                            conversationHistoryStatus !== "ready" ||
                            selectedSourceValidation.issues.length > 0
                          }
                          onClick={() =>
                            updateSources(
                              selectedSourceIds.filter(
                                (id) => id !== source.id,
                              ),
                            )
                          }
                        >
                          <X aria-hidden="true" size={14} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <textarea
                  id="workspace-message"
                  value={draft}
                  maxLength={MAX_WORKSPACE_MESSAGE_CHARACTERS}
                  rows={2}
                  placeholder={
                    selectedSourceIds.length
                      ? "Cari di dokumen terpilih"
                      : "Tanyakan sesuatu kepada " +
                        (currentProviderSnapshot ? mainName : "agen")
                  }
                  onChange={(event) => updateDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      composerRef.current?.requestSubmit();
                    }
                  }}
                  disabled={
                    sending ||
                    !activeProjectId ||
                    conversationHistoryStatus !== "ready"
                  }
                  aria-describedby="workspace-composer-help"
                />
                {sendError ? (
                  <p className={styles.composerError} role="alert">
                    {sendError}
                  </p>
                ) : null}
                {historyStorageError ? (
                  <p className={styles.composerError} role="status">
                    Salinan di perangkat ini gagal disimpan. Riwayat utama tetap
                    tersimpan di aplikasi.
                  </p>
                ) : null}
                <div className={styles.composerBar}>
                  <button
                    type="button"
                    className={styles.sourceButton}
                    aria-label={
                      selectedSourceIds.length
                        ? `Sumber · ${selectedSourceIds.length}`
                        : "Sumber"
                    }
                    title="Sumber"
                    aria-controls="workspace-context"
                    aria-expanded={contextPanelOpen}
                    onClick={openSourceContext}
                  >
                    <Plus aria-hidden="true" size={18} />
                    Sumber
                    {selectedSourceIds.length
                      ? " (" + selectedSourceIds.length + ")"
                      : ""}
                  </button>
                  {mainTarget === "vllm_local" && (
                    <AnswerMode
                      projectId={activeProjectId}
                      disabled={sending || Boolean(blockingTurn)}
                    />
                  )}{" "}
                  {mainTarget !== "vllm_local" &&
                  codexTargetReady &&
                  (supportedThinkingEfforts.length > 0 ||
                    selectedThinkingEffortUnavailable) ? (
                    <ComposerChoicePill
                      id="workspace-thinking"
                      name={`Reasoning effort ${mainName}`}
                      visibleName="Penalaran"
                      value={
                        selectedThinkingValue === ""
                          ? THINKING_STANDARD_VALUE
                          : selectedThinkingValue
                      }
                      disabled={
                        sending || conversationHistoryStatus !== "ready"
                      }
                      describedBy="workspace-thinking-help"
                      options={thinkingOptions}
                      onValueChange={(value) =>
                        updateThinkingEffort(
                          value === THINKING_STANDARD_VALUE ? "" : value,
                        )
                      }
                    />
                  ) : null}
                  <span className={styles.composerSpacer} />
                  <button
                    className={styles.plusButton}
                    type="button"
                    title="Pratinjau pesan"
                    aria-label="Pratinjau pesan"
                    disabled={!draft.trim()}
                    onClick={() => draftDialog.current?.showModal()}
                  >
                    <Eye size={18} />
                  </button>
                  <button
                    type="submit"
                    className={styles.sendButton}
                    disabled={composerDisabled || !draft.trim()}
                    aria-label={sending ? "Mengirim pesan" : "Kirim pesan"}
                  >
                    {sending ? (
                      <LoaderCircle
                        className={styles.spin}
                        aria-hidden="true"
                        size={17}
                      />
                    ) : (
                      <ArrowUp aria-hidden="true" size={17} strokeWidth={2.2} />
                    )}
                  </button>
                </div>
              </form>
              <dialog
                ref={draftDialog}
                className="reader-dialog draft-reader"
                aria-label="Pratinjau pesan"
              >
                <div className="reader-tools">
                  <strong>Pratinjau pesan</strong>
                  <Button
                    type="button"
                    onClick={() => draftDialog.current?.close()}
                  >
                    Lanjut menulis
                  </Button>
                </div>
                <WorkspaceMessage content={draft} />
              </dialog>
              <p id="workspace-composer-help" className={styles.composerHelp}>
                {selectedSourceIds.length
                  ? "Agen hanya dapat membaca sumber yang kamu pilih."
                  : "Pilih sumber untuk mencari di dokumen proyek."}
              </p>
            </div>
          </div>
        </div>

        <aside
          id="workspace-context"
          className={styles.contextPanel}
          aria-label="Konteks percakapan"
          aria-hidden={!contextPanelOpen}
        >
          <ResizeHandle
            label="Ubah lebar panel konteks"
            controls="workspace-context"
            className={styles.contextResize}
            {...contextResize.handleProps}
          />
          <header className={styles.contextHeader}>
            <div>
              <h2>Konteks</h2>
              <p>{activeProject?.name ?? "Pilih proyek"}</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={styles.contextClose}
              aria-label="Tutup panel konteks"
              onClick={() => setContextPanelOpen(false)}
            >
              <X aria-hidden="true" size={17} />
            </Button>
          </header>
          <div className={styles.contextScroll}>
            <section className={styles.contextSection}>
              <h3>Optimasi dan gaya jawaban</h3> <OptimizerModelQuickPicker />
              <ComposerChoicePill
                id="workspace-preference"
                name="Gaya jawaban"
                value={preference}
                disabled={
                  sending ||
                  conversationHistoryStatus !== "ready" ||
                  selectedSourceValidation.issues.length > 0
                }
                options={preferenceOptions}
                onValueChange={(value) =>
                  updatePreference(value as WorkspacePreference)
                }
              />
            </section>
            <section
              id="workspace-context-sources"
              className={styles.contextSection}
            >
              <div className={styles.contextSectionHeading}>
                <h3>Sumber proyek</h3>
                <Button asChild variant="ghost" size="sm">
                  <Link href="/sources">Kelola</Link>
                </Button>
              </div>
              <KnowledgeSourcePageControls
                state={knowledgeSourcePage}
                idPrefix="workspace-conversation-source"
                disabled={sending}
              />
              {sourceSelectionLimitExceeded ? (
                <p className={styles.contextNotice} role="alert">
                  {WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE}
                </p>
              ) : null}
              {sourceLoading ? (
                <p className={styles.contextNotice} role="status">
                  Memuat sumber proyek…
                </p>
              ) : sourceError ? (
                <div className={styles.sourceEmpty} role="status">
                  <p>Sumber gagal dimuat.</p>
                  <Button asChild variant="secondary" size="sm">
                    <Link href="/sources">
                      Buka Sumber
                      <ArrowUpRight aria-hidden="true" size={14} />
                    </Link>
                  </Button>
                </div>
              ) : activeSources.length ? (
                <div className={styles.contextSourceList}>
                  {activeSources.map((source) => {
                    return (
                      <label
                        key={source.id}
                        className={styles.sourceOption}
                        htmlFor={"workspace-source-" + source.id}
                      >
                        <input
                          id={"workspace-source-" + source.id}
                          type="checkbox"
                          checked={selectedSourceIds.includes(source.id)}
                          disabled={
                            sending ||
                            conversationHistoryStatus !== "ready" ||
                            (selectedSourceValidation.issues.length > 0 &&
                              !selectedSourceIds.includes(source.id))
                          }
                          onChange={(change) =>
                            updateSources(
                              change.target.checked
                                ? [...selectedSourceIds, source.id]
                                : selectedSourceIds.filter(
                                    (id) => id !== source.id,
                                  ),
                              source,
                            )
                          }
                        />
                        <span>
                          <strong>{source.displayName}</strong>
                          <small>
                            Versi {source.version ?? "tidak tersedia"} · siap
                            dipilih
                          </small>
                          <small>
                            {source.permission === "campus_indexer_allowed"
                              ? `Akses layanan kampus diizinkan. Akses ${mainName} diperiksa terpisah.`
                              : "Hanya di PromptLab. Isi dokumen tidak dikirim ke layanan kampus."}
                          </small>
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <div className={styles.sourceEmpty}>
                  <p>
                    {knowledgeSourcePage.total === 0
                      ? knowledgeSourcePage.search.trim()
                        ? "Tidak ada sumber yang cocok dengan pencarian ini."
                        : "Belum ada sumber yang siap dipilih."
                      : "Tidak ada sumber siap pakai di halaman ini. Cari sumber atau buka halaman berikutnya."}
                  </p>
                  <Button asChild variant="secondary" size="sm">
                    <Link href="/sources">
                      Tambah sumber
                      <ArrowUpRight aria-hidden="true" size={14} />
                    </Link>
                  </Button>
                </div>
              )}
              {selectedSourcesOnOtherPages.length ? (
                <div className={styles.contextSourceList}>
                  {selectedSourcesOnOtherPages.map((source) => (
                    <label
                      key={source.id}
                      className={styles.sourceOption}
                      htmlFor={"workspace-selected-source-" + source.id}
                    >
                      <input
                        id={"workspace-selected-source-" + source.id}
                        type="checkbox"
                        checked
                        disabled={
                          sending ||
                          conversationHistoryStatus !== "ready" ||
                          selectedSourceValidation.issues.length > 0
                        }
                        onChange={() =>
                          updateSources(
                            selectedSourceIds.filter((id) => id !== source.id),
                          )
                        }
                      />
                      <span>
                        <strong>{source.displayName}</strong>
                        <small>
                          {source.deleted
                            ? "Sumber tidak tersedia."
                            : `Versi ${source.version ?? "tidak tersedia"} · dipilih dari halaman lain`}
                        </small>
                        <small>
                          {source.deleted
                            ? "Izin penggunaan tidak dapat diperiksa."
                            : source.permission === "campus_indexer_allowed"
                              ? `Akses layanan kampus diizinkan. Akses ${mainName} diperiksa terpisah.`
                              : "Hanya di PromptLab. Isi dokumen tidak dikirim ke layanan kampus."}
                        </small>
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}
              {unavailableSources.length ? (
                <div className={styles.unavailableSources}>
                  <p>Belum siap</p>
                  {unavailableSources.map((source) => (
                    <small key={source.id}>
                      {source.displayName} · {source.extractStatus}
                    </small>
                  ))}
                </div>
              ) : null}
              {selectedSourceValidation.issues.length ? (
                <div className={styles.sourceIssues} role="status">
                  <p>
                    Pilihan ini belum dapat digunakan. Periksa status sumber
                    sebelum mengirim pesan.
                  </p>
                  <ul>
                    {selectedSourceValidation.issues.map((issue) => (
                      <li key={issue.id}>
                        <strong>{issue.displayName}</strong>
                        <span>{issue.reason}</span>
                      </li>
                    ))}
                  </ul>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={sending || conversationHistoryStatus !== "ready"}
                    onClick={() => {
                      const issueIds = new Set(
                        selectedSourceValidation.issues.map(
                          (issue) => issue.id,
                        ),
                      );
                      updateSources(
                        selectedSourceIds.filter((id) => !issueIds.has(id)),
                      );
                    }}
                  >
                    Hapus pilihan bermasalah
                  </Button>
                  {sourceSnapshotState === "failed" && activeProjectId ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={
                        sending || conversationHistoryStatus !== "ready"
                      }
                      onClick={() => {
                        knowledgeSourcePage.refresh();
                        void refreshSourcesForSend(
                          activeProjectId,
                          selectedSourceIds,
                        )
                          .then(() => setSendError(null))
                          .catch((cause: unknown) =>
                            setSendError(
                              cause instanceof Error
                                ? cause.message
                                : "Daftar sumber belum dapat dimuat ulang.",
                            ),
                          );
                      }}
                    >
                      Muat ulang daftar sumber
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </section>

            <section className={styles.contextSection}>
              <h3>Pencarian dokumen</h3>
              <label className={styles.retrievalControl}>
                <span>Strategi</span>
                <select
                  value={selectedRetrievalStrategy}
                  disabled={
                    sending ||
                    conversationHistoryStatus !== "ready" ||
                    (activeSources.length === 0 &&
                      selectedSourceValidation.allowedSourceIds.length === 0)
                  }
                  onChange={(event) =>
                    updateRetrievalStrategy(event.target.value)
                  }
                >
                  <option value="auto">Otomatis</option>
                  <option value="lexical">Kata kunci</option>
                  <option value="graph">Hubungan antartopik</option>
                  {hybridRetrievalReady ||
                  selectedRetrievalStrategy === "hybrid" ? (
                    <option value="hybrid" disabled={!hybridRetrievalReady}>
                      Kata kunci dan makna
                      {!hybridRetrievalReady ? " (belum siap)" : ""}
                    </option>
                  ) : null}
                  <option value="full_context">Seluruh isi dokumen</option>
                </select>
              </label>
              <p className={styles.contextNotice}>
                Pilih Otomatis agar Senopati menentukan cara mencari informasi
                di dokumen yang Anda pilih.
              </p>
              {selectedSourceIds.length > 0 && !hybridRetrievalReady ? (
                <p className={styles.contextNotice}>
                  Pencarian berdasarkan makna belum tersedia untuk dokumen yang
                  dipilih.
                </p>
              ) : null}
              {selectedRetrievalStrategy === "graph" ? (
                <p className={styles.contextNotice}>
                  Buat peta hubungan untuk dokumen yang dipilih melalui halaman
                  Sumber sebelum memakai pilihan ini.
                </p>
              ) : null}
            </section>

            <section className={styles.contextSection}>
              <h3>Akses & alat</h3>
              <details
                className={styles.folderPicker}
                onToggle={(event) =>
                  setWorkspaceAccessOpen(event.currentTarget.open)
                }
              >
                <summary>
                  <FolderOpen aria-hidden="true" size={15} />
                  Baca file workspace
                </summary>
                <div className={styles.folderPickerBody}>
                  <p>
                    Folder hanya dapat dibaca setelah akses proyek diberikan.
                    File tidak diimpor otomatis.
                  </p>
                  {workspaceAccessOpen ? (
                    <LocalSourceBrowser onImported={onLocalSourceImported} />
                  ) : null}
                </div>
              </details>
              <details
                className={styles.folderPicker}
                onToggle={(event) =>
                  setFileReviewOpen(event.currentTarget.open)
                }
              >
                <summary>
                  <FolderOpen aria-hidden="true" size={15} />
                  Tinjau usulan file
                </summary>
                <div className={styles.folderPickerBody}>
                  <p>
                    Usulan dapat diuji pada snapshot sebelum Anda menyetujui
                    perubahan.
                  </p>
                  {fileReviewOpen ? (
                    <LocalFileReview
                      projectId={activeProjectId}
                      codexTarget={{
                        provider: mainTarget,
                        state: providerLoading
                          ? "loading"
                          : codexTargetReady
                            ? "available"
                            : "unavailable",
                        modelId: codexTarget?.requestedModel ?? null,
                        ...(selectedThinkingEffort
                          ? { reasoningEffort: selectedThinkingEffort }
                          : {}),
                        message: providerError,
                      }}
                      codexOptimizer={{
                        state: optimizerSettingsState.loading
                          ? "loading"
                          : optimizerReady
                            ? "available"
                            : "unavailable",
                        modelId: optimizerSelection?.model ?? null,
                        message: optimizerSettingsState.error,
                      }}
                    />
                  ) : null}
                </div>
              </details>
            </section>

            <section className={styles.contextSection}>
              <h3>Model dan penalaran</h3>
              <div className={styles.modelSummary}>
                <span className={styles.statusDot} aria-hidden="true" />
                <span>
                  <strong>{codexModel?.displayName ?? mainName}</strong>
                  <small>
                    {codexTargetReady
                      ? "Model siap digunakan"
                      : "Periksa koneksi model"}
                  </small>
                </span>
                <Button asChild variant="ghost" size="sm">
                  <Link href="/settings" aria-label="Atur model utama">
                    Atur
                  </Link>
                </Button>
              </div>
              {codexTargetReady && supportedThinkingEfforts.length > 0 ? (
                <p
                  id="workspace-thinking-help"
                  className={styles.contextNotice}
                >
                  Tingkat penalaran yang lebih tinggi dapat membantu menjawab
                  pertanyaan rumit dan memerlukan waktu lebih lama.
                </p>
              ) : null}
            </section>
          </div>
        </aside>
      </div>
    </section>
  );
}
