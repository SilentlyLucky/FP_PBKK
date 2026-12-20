export interface RunActivityEvent {
  id?: string;
  runId?: string;
  sequence?: number;
  timestamp?: string;
  eventType: string;
  payload?: unknown;
}

export interface RunActivityContext {
  provider?: string | null;
  providerLabel?: string | null;
  model?: string | null;
  purpose?: string | null;
}

export interface RunActivityDetail {
  label: string;
  value: string;
}

export interface RunActivityPresentation {
  title: string;
  summary: string;
  toolName?: string;
  toolState?: "started" | "completed" | "failed" | "unavailable";
  selectedToolNames?: string[];
  provider?: string;
  model?: string;
  details: RunActivityDetail[];
}

const tools = {
  analyze_history: {
    label: "Menganalisis riwayat",
    purpose: "Menggunakan ringkasan pesan terdahulu sebagai konteks.",
  },
  search_knowledge: {
    label: "Mencari sumber pengetahuan",
    purpose: "Mencari materi terpilih untuk konteks prompt.",
  },
  search_verified_memory: {
    label: "Mencari memori terverifikasi",
    purpose: "Mencari hasil eksperimen terverifikasi sebagai referensi.",
  },
  get_source: {
    label: "Membaca potongan sumber",
    purpose: "Mengambil potongan sumber yang sudah ditemukan.",
  },
  estimate_tokens: {
    label: "Memperkirakan jumlah token",
    purpose: "Mengukur perkiraan token dari teks yang diproses.",
  },
  inspect_capabilities: {
    label: "Memeriksa kemampuan provider",
    purpose: "Memeriksa kemampuan provider yang dipilih.",
  },
  validate_candidate: {
    label: "Memvalidasi kandidat prompt",
    purpose: "Memeriksa kandidat terhadap aturan dan invariant tersimpan.",
  },
  evaluate_subset: {
    label: "Menguji sebagian kasus",
    purpose: "Menjalankan pemeriksaan pada kasus uji yang dipilih.",
  },
  search_graph_entities: {
    label: "Mencari entitas di GraphRAG",
    purpose: "Mencari entitas pada indeks graf yang tersedia.",
  },
  traverse_graph: {
    label: "Menelusuri relasi GraphRAG",
    purpose: "Menelusuri relasi dari entitas yang dipilih.",
  },
  get_graph_evidence: {
    label: "Mengambil bukti GraphRAG",
    purpose: "Mengambil bukti dari pernyataan graf yang dipilih.",
  },
  get_graph_status: {
    label: "Memeriksa status GraphRAG",
    purpose: "Memeriksa ketersediaan dan ukuran indeks graf.",
  },
  campus_graph_extraction: {
    label: "Mengekstrak graf sumber",
    purpose: "Meminta ekstraksi graf untuk potongan sumber yang disetujui.",
  },
  call_codex_target: {
    label: "Meminta jawaban",
    purpose: "Senopati menjawab dengan bukti sumber yang sudah dipilih.",
  },
} as const;

type ToolName = keyof typeof tools;
type AgentToolName = Exclude<ToolName, "campus_graph_extraction">;

const eventTypes = new Set([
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
  "experiment.created",
  "experiment.decision",
  "run.completed",
  "run.failed",
]);

const safeModelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const safeCodePattern = /^(?:[A-Z][A-Z0-9_]{0,79}|[a-z][a-z0-9_]{0,79})$/;
const safePhasePattern = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function safeToolName(value: unknown): ToolName | null {
  return typeof value === "string" && Object.hasOwn(tools, value)
    ? (value as ToolName)
    : null;
}

function safeAgentToolName(value: unknown): AgentToolName | null {
  const name = safeToolName(value);
  return name && name !== "campus_graph_extraction" ? name : null;
}

function safeModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return safeModelPattern.test(trimmed) ? trimmed : null;
}

function safeFingerprint(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
    ? value
    : null;
}

function safeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return safeCodePattern.test(trimmed) ? trimmed : null;
}

function safePhase(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return safePhasePattern.test(trimmed) ? trimmed : null;
}

function safeEventType(value: string): string | null {
  return /^[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*$/.test(value) &&
    value.length <= 80
    ? value
    : null;
}

function allowedValue<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
): Values[number] | null {
  return typeof value === "string" &&
    (values as readonly string[]).includes(value)
    ? (value as Values[number])
    : null;
}

function safeRetrievalFallbackReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("ambiguous_entity:")) return "ambiguous_entity";
  return allowedValue(value, [
    "no_sources_selected",
    "source_selection_not_current_in_project",
    "source_permission_not_granted",
    "selected_snapshot_not_found",
    "no_active_snapshot",
    "selected_snapshot_stale_or_unavailable",
    "active_snapshot_stale",
    "selected_sources_not_in_snapshot",
    "no_current_sources_selected",
    "no_lexical_graph_seed",
    "complete_path_exceeds_context_budget",
    "no_complete_supported_path",
    "auto_graph_unavailable_at_enqueue",
    "auto_graph_unavailable_at_worker_preflight",
    "auto_graph_unavailable_during_retrieval",
    "workspace_target_preflight",
    "senopati_selected_lexical",
    "senopati_selected_hybrid",
    "senopati_selected_graph",
    "senopati_skipped_retrieval",
    "semantic_index_not_ready",
    "embedding_endpoint_not_configured",
    "embedding_credential_not_configured",
    "embedding_model_not_configured",
    "embedding_endpoint_invalid",
    "embedding_timeout_invalid",
    "embedding_configuration_invalid",
    "embedding_requested_model_mismatch",
    "embedding_profile_invalid",
    "embedding_response_invalid",
    "knowledge_embedding_persistence_failed",
    "knowledge_embedding_job_failed",
    "campus_embedding_auth_required",
    "campus_embedding_provider_http_error",
    "campus_embedding_provider_response_invalid",
    "campus_embedding_provider_timeout",
    "campus_embedding_provider_aborted",
  ] as const);
}

function projectProviderFailureDiagnostics(
  value: unknown,
): Record<string, unknown> | null {
  const diagnostics = record(value);
  if (!diagnostics) return null;

  const projected: Record<string, unknown> = {};
  const phase = allowedValue(diagnostics.phase, [
    "request_headers",
    "response_headers",
    "response_body",
  ] as const);
  if (phase) projected.phase = phase;

  const elapsedMs = safeCount(diagnostics.elapsedMs);
  if (elapsedMs !== null && elapsedMs <= 600_000)
    projected.elapsedMs = elapsedMs;

  const responseStatus = safeCount(diagnostics.responseStatus);
  if (
    responseStatus !== null &&
    responseStatus >= 100 &&
    responseStatus <= 599
  ) {
    projected.responseStatus = responseStatus;
  }
  const transportCode = safeProviderTransportCode(diagnostics.transportCode);
  if (transportCode) projected.transportCode = transportCode;

  return Object.keys(projected).length ? projected : null;
}

function safeProviderTransportCode(value: unknown): string | null {
  return allowedValue(value, [
    "ECONNRESET",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET",
    "OTHER",
  ] as const);
}

function providerFailureSummary(
  value: unknown,
  remoteOutcomeUnknown: boolean,
): string | null {
  const diagnostics = record(value);
  if (!diagnostics) return null;

  const phase = allowedValue(diagnostics.phase, [
    "request_headers",
    "response_headers",
    "response_body",
  ] as const);
  const elapsedMs = safeCount(diagnostics.elapsedMs);
  const elapsed =
    elapsedMs === null
      ? ""
      : ` setelah ${Math.round(elapsedMs / 100) / 10} detik`;
  const responseStatus = safeCount(diagnostics.responseStatus);
  const transportCode = safeProviderTransportCode(diagnostics.transportCode);
  const transport = transportCode ? ` (${transportCode})` : "";

  if (phase === "request_headers") {
    return remoteOutcomeUnknown
      ? `Request ke gateway Senopati terputus sebelum header respons HTTP diterima${elapsed}${transport}. Gateway mungkin sudah menerima request; periksa status Run sebelum mengirim ulang.`
      : `Request ke gateway Senopati berhenti sebelum header respons HTTP diterima${elapsed}${transport}. Periksa koneksi atau kapasitas gateway, lalu coba lagi.`;
  }
  if (responseStatus !== null && responseStatus >= 400) {
    if (remoteOutcomeUnknown && responseStatus >= 500) {
      return `Gateway Senopati mengembalikan HTTP ${responseStatus}${elapsed}. Hasil pemrosesan request belum diketahui; periksa status Run sebelum mengirim ulang.`;
    }
    return responseStatus === 504
      ? `Gateway Senopati mengembalikan HTTP 504${elapsed}. Gateway menghentikan request sebelum jawaban selesai; coba lagi nanti atau periksa kapasitas gateway.`
      : `Gateway Senopati mengembalikan HTTP ${responseStatus}. Periksa status provider, lalu coba lagi.`;
  }
  if (phase === "response_body") {
    return remoteOutcomeUnknown
      ? `Koneksi Senopati terputus saat membaca isi respons${elapsed}${transport}. Hasil pemrosesan belum diketahui; periksa status Run sebelum mengirim ulang.`
      : `Gateway Senopati telah mengirim header respons, tetapi isi respons gagal diproses${elapsed}. Coba lagi atau periksa model Senopati di Pengaturan.`;
  }
  if (phase === "response_headers") {
    return `Gateway Senopati mengirim header respons${elapsed}, tetapi status HTTP tidak tercatat. Periksa koneksi provider, lalu coba lagi.`;
  }
  if (responseStatus !== null) {
    return `Senopati merespons dengan HTTP ${responseStatus}, tetapi jawaban gagal diproses${elapsed}. Coba lagi atau periksa model Senopati di Pengaturan.`;
  }
  return null;
}

const providers = [
  "codex_app_server",
  "campus_gateway",
  "claude_cli",
  "vllm_local",
  "fixture",
] as const;
const purposes = [
  "target",
  "optimizer",
  "evaluator",
  "auxiliary",
  "graph_indexing",
  "graph_query_model",
] as const;
const retrievalStrategies = [
  "auto",
  "none",
  "lexical",
  "hybrid",
  "graph",
  "full_context",
] as const;
const statuses = [
  "created",
  "queued",
  "running",
  "succeeded",
  "failed",
  "canceled",
  "cancel_requested",
  "interrupted_unknown",
  "paused_quota",
  "paused_auth_required",
  "paused_awaiting_user",
  "paused_action_required",
] as const;
const optimizationOutcomes = [
  "candidate_ready",
  "incomplete",
  "clarification_required",
  "no_change_recommended",
  "candidate_rejected",
] as const;
const subjects = ["baseline", "candidate"] as const;
const taskRoutes = [
  "chat",
  "math",
  "code",
  "doc_qa",
  "doc_relational",
] as const;

const solverPhases = new Set([
  "solving",
  "math_attempt",
  "math_tool",
  "math_verdict",
  "code_attempt",
  "code_verdict",
  "sandbox_unavailable",
]);
const mathAttempts = ["A", "B", "C", "think"] as const;
const codeModes = ["think", "direct", "repair"] as const;
const solverBadges = [
  "Terverifikasi",
  "Selesai penuh",
  "Ragu",
  "Lolos contoh",
  "Lolos cek dasar",
  "Tidak dieksekusi",
] as const;

/** Agen v4 math and coding steps: labels, counts and short final answers only. */
function projectSolverStep(
  payload: Record<string, unknown>,
  projected: Record<string, unknown>,
): void {
  const route = allowedValue(payload.route, taskRoutes);
  if (route) projected.route = route;
  const stepStatus = allowedValue(payload.status, [
    "started",
    "completed",
  ] as const);
  if (stepStatus) projected.stepStatus = stepStatus;
  const attempt = allowedValue(payload.attempt, mathAttempts);
  if (attempt) projected.attempt = attempt;
  const mode = allowedValue(payload.mode, [
    ...codeModes,
    "auto",
    "none",
    "thinking",
  ] as const);
  if (mode) projected.solverMode = mode;
  const badge = allowedValue(payload.badge, solverBadges);
  if (badge) projected.badge = badge;
  const programLanguage = allowedValue(payload.programLanguage, [
    "python",
    "c",
    "cpp",
    "javascript",
    "typescript",
    "sql",
    "bash",
    "java",
    "other",
  ] as const);
  if (programLanguage) projected.programLanguage = programLanguage;
  for (const key of ["ok", "cut", "executed"]) {
    if (typeof payload[key] === "boolean") projected[key] = payload[key];
  }
  for (const key of [
    "execs",
    "outTokens",
    "seconds",
    "passed",
    "total",
    "trials",
    "attempts",
    "testCount",
  ]) {
    const count = safeCount(payload[key]);
    if (count !== null) projected[key] = count;
  }
  if (typeof payload.answer === "string" && payload.answer.trim())
    projected.answer = payload.answer.trim().slice(0, 120);
}

function programLanguageLabel(value: unknown): string | null {
  const labels: Record<string, string> = {
    python: "Python",
    c: "C",
    cpp: "C++",
    javascript: "JavaScript (Node.js)",
    typescript: "TypeScript",
    sql: "SQL (SQLite)",
    bash: "Bash",
    java: "Java",
    other: "Lainnya, tidak dijalankan",
  };
  return typeof value === "string" ? (labels[value] ?? null) : null;
}

function attemptLabel(value: unknown): string | null {
  switch (value) {
    case "A":
      return "Percobaan A (langsung)";
    case "B":
      return "Percobaan B (dengan Python)";
    case "C":
      return "Percobaan C (Python, seed lain)";
    case "think":
      return "Thinking penuh";
    default:
      return null;
  }
}

function codeModeLabel(value: unknown): string | null {
  switch (value) {
    case "think":
      return "Kode dengan thinking";
    case "direct":
      return "Kode langsung";
    case "repair":
      return "Perbaikan kode";
    default:
      return null;
  }
}

function taskRouteLabel(value: unknown): string | null {
  switch (value) {
    case "math":
      return "Matematika";
    case "code":
      return "Kode";
    case "doc_qa":
      return "Pertanyaan dokumen";
    case "doc_relational":
      return "Hubungan antar dokumen";
    case "chat":
      return "Percakapan";
    default:
      return null;
  }
}

function difficultyLabel(value: unknown): string | null {
  return value === "easy"
    ? "Mudah"
    : value === "medium"
      ? "Sedang"
      : value === "hard"
        ? "Sulit"
        : null;
}
const sources = ["user", "generated"] as const;
const completenessValues = ["complete", "partial", "unknown"] as const;
const effortValues = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const effortResolutionValues = [
  "explicit",
  "advertised_default",
  "first_advertised_supported",
  "unsupported_recommendation_fallback",
  "model_specific_auto_policy",
  "provider_default",
  "task_aware_recommendation",
] as const;

function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function projectMetric(value: unknown): Record<string, unknown> | null {
  const metric = record(value);
  if (!metric) return null;
  const status = allowedValue(metric.status, [
    "reported",
    "estimated",
    "unknown",
  ] as const);
  if (!status) return null;
  const projected: Record<string, unknown> = { status };
  const count = safeCount(metric.value);
  if (status === "unknown") {
    projected.value = null;
  } else if (count !== null) {
    projected.value = count;
  } else {
    return null;
  }
  return projected;
}

function projectUsage(value: unknown): Record<string, unknown> | null {
  const usage = record(value);
  if (!usage) return null;
  const projected: Record<string, unknown> = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
  ]) {
    const metric = projectMetric(usage[key]);
    if (metric) projected[key] = metric;
  }
  const completeness = allowedValue(usage.completeness, completenessValues);
  if (completeness) projected.completeness = completeness;
  return Object.keys(projected).length ? projected : null;
}

function projectWorkspaceChatProvenance(
  value: unknown,
): Record<string, unknown> | null {
  const workspaceChat = record(value);
  if (!workspaceChat) return null;
  const projected: Record<string, unknown> = {};
  const strategy = allowedValue(
    workspaceChat.retrievalStrategy,
    retrievalStrategies,
  );
  if (strategy) projected.retrievalStrategy = strategy;
  if (Array.isArray(workspaceChat.sourceIds))
    projected.sourceCount = workspaceChat.sourceIds.length;
  for (const key of ["graphEvidenceStatus", "retrievalEvidenceStatus"]) {
    const status = allowedValue(workspaceChat[key], [
      "not_requested",
      "retrieval_not_run",
      "no_evidence_found",
      "evidence_included",
    ] as const);
    if (status) projected[key] = status;
  }
  for (const [sourceKey, targetKey] of [
    ["graphEvidence", "graphEvidenceCount"],
    ["retrievalEvidence", "retrievalEvidenceCount"],
  ] as const) {
    const evidence = workspaceChat[sourceKey];
    if (Array.isArray(evidence)) projected[targetKey] = evidence.length;
  }
  const traceIds = [
    ...(Array.isArray(workspaceChat.graphTraceIds)
      ? workspaceChat.graphTraceIds
      : []),
    ...(Array.isArray(workspaceChat.retrievalTraceIds)
      ? workspaceChat.retrievalTraceIds
      : []),
  ].filter((traceId): traceId is string => typeof traceId === "string");
  if (traceIds.length) projected.traceCount = new Set(traceIds).size;
  const targetCalls = safeCount(workspaceChat.codexTargetCalls);
  if (targetCalls !== null) projected.targetCallCount = targetCalls;
  const promptCharacters = safeCount(workspaceChat.targetPromptCharacters);
  if (promptCharacters !== null)
    projected.targetPromptCharacters = promptCharacters;
  const targetContextHash = workspaceChat.targetContextHash;
  projected.targetContextHashPresent =
    typeof targetContextHash === "string" &&
    /^[a-f0-9]{64}$/u.test(targetContextHash);
  const artifact = record(workspaceChat.targetInputArtifact);
  projected.targetInputArtifactPresent =
    artifact?.format === "promptlab-workspace-target-input-v1" &&
    typeof artifact.targetInput === "string";
  const outcome = allowedValue(workspaceChat.outcome, [
    "answered",
    "clarification_required",
    "no_change_recommended",
    "optimized_prompt_executed",
  ] as const);
  if (outcome) projected.outcome = outcome;
  const solver = record(workspaceChat.solver);
  if (solver) {
    const badge = allowedValue(solver.badge, solverBadges);
    if (badge) projected.solverBadge = badge;
    const kind = allowedValue(solver.kind, ["math", "code"] as const);
    if (kind) projected.solverKind = kind;
  }
  return Object.keys(projected).length ? projected : null;
}

function projectToolSummary(
  toolName: ToolName,
  value: unknown,
  kind: "argumentsSummary" | "resultSummary",
): Record<string, unknown> | null {
  const summary = record(value);
  if (!summary) return null;
  const projected: Record<string, unknown> = {};
  const numberFieldsByTool: Record<ToolName, readonly string[]> = {
    analyze_history: ["messageCount", "findingsCount"],
    search_knowledge: ["sourceCount", "limit", "resultCount"],
    search_verified_memory: ["queryCharacters", "limit", "resultCount"],
    get_source: ["characterCount"],
    estimate_tokens: ["textCharacters", "estimatedTokens"],
    inspect_capabilities: [],
    validate_candidate: [
      "candidateCharacters",
      "invariantCount",
      "preservedCount",
      "missingCount",
    ],
    evaluate_subset: [
      "developmentCaseCount",
      "passedChecks",
      "totalChecks",
      "passedCases",
      "totalCases",
    ],
    search_graph_entities: [
      "limit",
      "resultCount",
      "pathCount",
      "evidenceCount",
      "sourceVersionCount",
    ],
    traverse_graph: [
      "seedCount",
      "maxHops",
      "maxNodes",
      "nodeCount",
      "edgeCount",
      "pathCount",
    ],
    get_graph_evidence: ["assertionCount", "resultCount"],
    get_graph_status: ["revision", "entityCount", "assertionCount"],
    campus_graph_extraction: ["attemptNumber"],
    call_codex_target: ["promptCharacters", "responseCharacters"],
  };
  for (const key of numberFieldsByTool[toolName]) {
    const count = safeCount(summary[key]);
    if (count !== null) projected[key] = count;
  }
  for (const key of [
    "truncated",
    "valid",
    "clipped",
    "available",
    "remoteOutcomeUnknown",
    "remoteOutcomeMayBeUnknown",
  ]) {
    if (typeof summary[key] === "boolean") projected[key] = summary[key];
  }
  for (const key of [
    "invariantStatus",
    "status",
    "executionStatus",
    "errorCode",
    "method",
  ]) {
    const value = safeCode(summary[key]);
    if (value) projected[key] = value;
  }
  if (toolName === "search_verified_memory") {
    const reason = allowedValue(summary.reason, [
      "frozen_source_scope_mismatch",
      "frozen_sources_stale",
      "query_required",
      "no_matching_verified_memories",
      "context_budget_exceeded",
    ] as const);
    if (reason) projected.reason = reason;
  }
  if (kind === "argumentsSummary") {
    const queryFingerprint = safeFingerprint(summary.queryFingerprint);
    if (queryFingerprint) projected.queryFingerprint = queryFingerprint;
    const promptFingerprint = safeFingerprint(summary.promptFingerprint);
    if (promptFingerprint) projected.promptFingerprint = promptFingerprint;
  }
  if (toolName === "call_codex_target") {
    const responseModel = safeModel(summary.responseModel);
    if (responseModel) projected.responseModel = responseModel;
  }
  if (kind === "argumentsSummary" && toolName === "inspect_capabilities") {
    const provider = allowedValue(summary.provider, providers);
    if (provider) projected.provider = provider;
  }
  return Object.keys(projected).length ? projected : null;
}

function projectAnalysisInput(value: unknown): Record<string, unknown> | null {
  const input = record(value);
  if (!input) return null;
  const projected: Record<string, unknown> = {};
  for (const key of [
    "requestCharacters",
    "promptCharacters",
    "objectiveCharacters",
    "invariantCount",
    "testCaseCount",
    "baselineResultCount",
    "evaluationEvidenceCount",
    "selectedSourceCount",
    "historySummaryCount",
    "clarificationCount",
  ]) {
    const count = safeCount(input[key]);
    if (count !== null) projected[key] = count;
  }
  const requestFingerprint = safeFingerprint(input.requestFingerprint);
  if (requestFingerprint) projected.requestFingerprint = requestFingerprint;
  const retrievalStrategy = allowedValue(
    input.retrievalStrategy,
    retrievalStrategies,
  );
  if (retrievalStrategy) projected.retrievalStrategy = retrievalStrategy;
  if (typeof input.targetAvailable === "boolean")
    projected.targetAvailable = input.targetAvailable;
  const targetModel = safeModel(input.targetModel);
  if (targetModel) projected.targetModel = targetModel;
  const priorToolResults = Array.isArray(input.priorToolResults)
    ? input.priorToolResults.slice(0, 8).flatMap((value) => {
        const item = record(value);
        const toolName = safeAgentToolName(item?.toolName);
        if (!item || !toolName) return [];
        const resultSummary = projectToolSummary(
          toolName,
          item.resultSummary,
          "resultSummary",
        );
        return [
          {
            toolName,
            ...(resultSummary ? { resultSummary } : {}),
          },
        ];
      })
    : [];
  if (priorToolResults.length) projected.priorToolResults = priorToolResults;
  return Object.keys(projected).length ? projected : null;
}

/**
 * Projects only presentation-safe fields for the project-wide Monitoring SSE.
 * It deliberately excludes prompts, raw summaries and tool arguments, answers,
 * IDs, filesystem paths, provider payloads, and arbitrary nested JSON.
 */
export function projectRunActivityPayload(
  eventType: string,
  value: unknown,
): Record<string, unknown> {
  const payload = record(value);
  if (!payload || !eventTypes.has(eventType)) return {};
  const projected: Record<string, unknown> = {};
  const status = allowedValue(payload.status, statuses);
  if (status) projected.status = status;
  const provider = allowedValue(payload.provider, providers);
  if (provider) projected.provider = provider;
  const purpose = allowedValue(payload.purpose, purposes);
  if (purpose) projected.purpose = purpose;
  for (const key of [
    "model",
    "responseModel",
    "requestedModel",
    "resolvedModel",
  ]) {
    const model = safeModel(payload[key]);
    if (model) projected[key] = model;
  }
  const phase = safePhase(payload.phase);
  if (phase) projected.phase = phase;
  const retrievalStrategy = allowedValue(
    payload.retrievalStrategy,
    retrievalStrategies,
  );
  if (retrievalStrategy) projected.retrievalStrategy = retrievalStrategy;
  if (phase === "task_spec" || phase === "answering") {
    const route = allowedValue(payload.route, taskRoutes);
    if (route) projected.route = route;
  }
  if (phase === "answering" && typeof payload.thinking === "boolean")
    projected.thinking = payload.thinking;
  if (phase && solverPhases.has(phase)) projectSolverStep(payload, projected);
  if (phase === "task_spec") {
    const specSource = allowedValue(payload.specSource, [
      "model",
      "fallback",
    ] as const);
    if (specSource) projected.specSource = specSource;
    const difficulty = allowedValue(payload.difficulty, [
      "easy",
      "medium",
      "hard",
    ] as const);
    if (difficulty) projected.difficulty = difficulty;
    if (typeof payload.needsDocuments === "boolean")
      projected.needsDocuments = payload.needsDocuments;
    for (const key of ["givenCount", "searchQueryCount"]) {
      const count = safeCount(payload[key]);
      if (count !== null) projected[key] = count;
    }
    if (typeof payload.task === "string" && payload.task.trim())
      projected.task = payload.task.trim().slice(0, 600);
  }
  if (phase === "knowledge_retrieval") {
    const strategyRequested = allowedValue(
      payload.strategyRequested,
      retrievalStrategies,
    );
    const strategyUsed = allowedValue(
      payload.strategyUsed,
      retrievalStrategies,
    );
    if (strategyRequested) projected.strategyRequested = strategyRequested;
    if (strategyUsed) projected.strategyUsed = strategyUsed;
    const fallbackReason = safeRetrievalFallbackReason(payload.fallbackReason);
    if (fallbackReason) projected.fallbackReason = fallbackReason;
    const retrievalReason = safeRetrievalFallbackReason(
      payload.retrievalReason,
    );
    if (retrievalReason) projected.retrievalReason = retrievalReason;
    for (const key of [
      "evidenceCount",
      "pathCount",
      "estimatedContextTokens",
      "elapsedMs",
    ]) {
      const count = safeCount(payload[key]);
      if (count !== null) projected[key] = count;
    }
  }
  const reasoningEffort = allowedValue(payload.reasoningEffort, effortValues);
  if (reasoningEffort) projected.reasoningEffort = reasoningEffort;
  const reasoningEffortSelection = allowedValue(
    payload.reasoningEffortSelection,
    ["selected", "auto"] as const,
  );
  if (reasoningEffortSelection)
    projected.reasoningEffortSelection = reasoningEffortSelection;
  const effortResolution = allowedValue(
    payload.effortResolution,
    effortResolutionValues,
  );
  if (effortResolution) projected.effortResolution = effortResolution;
  const mode = allowedValue(payload.mode, [
    "prompt_optimization",
    "controlled_evaluation",
    "direct_run",
    "workspace_chat",
  ] as const);
  if (mode) projected.mode = mode;
  const subject = allowedValue(payload.subject, subjects);
  if (subject) projected.subject = subject;
  const source = allowedValue(payload.source, sources);
  if (source) projected.source = source;
  const completeness = allowedValue(payload.completeness, completenessValues);
  if (completeness) projected.completeness = completeness;
  const turn = safeCount(payload.turn);
  if (turn !== null) projected.turn = turn;
  const attemptNumber = safeCount(payload.attemptNumber);
  if (attemptNumber !== null) projected.attemptNumber = attemptNumber;
  const modelCall = safeCount(payload.modelCall);
  if (modelCall !== null) projected.modelCall = modelCall;
  const decisionOutcome = allowedValue(payload.decisionOutcome, [
    "tool_calls_selected",
    "candidate_proposed",
    "no_change_recommended",
    "clarification_required",
    "final_answer",
    "finished",
    "continue",
  ] as const);
  if (decisionOutcome) projected.decisionOutcome = decisionOutcome;
  const optimizationDecision = allowedValue(payload.decision, [
    "no_change",
  ] as const);
  if (optimizationDecision) projected.decision = optimizationDecision;
  if (eventType === "agent.action") {
    const analysisInput = projectAnalysisInput(payload.analysisInput);
    if (analysisInput) projected.analysisInput = analysisInput;
  }
  const caseCount = safeCount(payload.count);
  if (caseCount !== null) projected.count = caseCount;
  const sourceCount = safeCount(payload.sourceCount);
  if (sourceCount !== null) projected.sourceCount = sourceCount;
  if (typeof payload.remoteOutcomeKnown === "boolean")
    projected.remoteOutcomeKnown = payload.remoteOutcomeKnown;
  if (typeof payload.remoteOutcomeUnknown === "boolean")
    projected.remoteOutcomeUnknown = payload.remoteOutcomeUnknown;
  if (typeof payload.remoteOutcomeMayBeUnknown === "boolean")
    projected.remoteOutcomeMayBeUnknown = payload.remoteOutcomeMayBeUnknown;
  const errorCode = safeCode(payload.errorCode);
  if (errorCode) projected.errorCode = errorCode;
  if (eventType === "run.failed") {
    const providerDiagnostics = projectProviderFailureDiagnostics(
      payload.providerDiagnostics,
    );
    if (providerDiagnostics)
      projected.providerDiagnostics = providerDiagnostics;
  }

  const selectedTools = Array.isArray(payload.selectedTools)
    ? payload.selectedTools
        .map(safeAgentToolName)
        .filter((name): name is AgentToolName => name !== null)
        .slice(0, 8)
    : [];
  if (selectedTools.length) projected.selectedTools = selectedTools;

  const isToolEvent =
    eventType === "tool.started" || eventType === "tool.completed";
  const toolName =
    safeToolName(payload.toolName) ??
    (isToolEvent && payload.tool === "campus_graph_extraction"
      ? "campus_graph_extraction"
      : null);
  if (toolName) {
    projected.toolName = toolName;
    const graphArgumentsSummary =
      toolName === "campus_graph_extraction" &&
      payload.attemptNumber !== undefined
        ? { attemptNumber: payload.attemptNumber }
        : undefined;
    const graphResultSummary =
      toolName === "campus_graph_extraction"
        ? {
            status: payload.status,
            errorCode: payload.errorCode,
            remoteOutcomeUnknown: payload.remoteOutcomeUnknown,
            remoteOutcomeMayBeUnknown: payload.remoteOutcomeMayBeUnknown,
          }
        : undefined;
    const argumentsSummary = projectToolSummary(
      toolName,
      payload.argumentsSummary ?? graphArgumentsSummary,
      "argumentsSummary",
    );
    const resultSummary = projectToolSummary(
      toolName,
      payload.resultSummary ?? graphResultSummary,
      "resultSummary",
    );
    if (argumentsSummary) projected.argumentsSummary = argumentsSummary;
    if (resultSummary) projected.resultSummary = resultSummary;
  }

  const topLevelUsage = projectUsage(payload);
  if (topLevelUsage) Object.assign(projected, topLevelUsage);
  const usage = projectUsage(payload.usage);
  if (usage) projected.usage = usage;

  if (eventType === "run.completed") {
    if (typeof payload.text === "string")
      projected.answerPresent = payload.text.length > 0;
    const workspaceChat = projectWorkspaceChatProvenance(payload.workspaceChat);
    if (workspaceChat) projected.workspaceChat = workspaceChat;
    const result = record(payload.result);
    if (result) {
      const projectedResult: Record<string, unknown> = {};
      const resultStatus = allowedValue(result.status, optimizationOutcomes);
      const outcome = allowedValue(result.outcome, optimizationOutcomes);
      const latestRevisionOutcome = allowedValue(
        result.latestRevisionOutcome,
        optimizationOutcomes,
      );
      const candidate = record(result.candidate);
      const candidateOutcome = allowedValue(
        candidate?.outcome,
        optimizationOutcomes,
      );
      if (resultStatus) projectedResult.status = resultStatus;
      if (outcome) projectedResult.outcome = outcome;
      if (latestRevisionOutcome)
        projectedResult.latestRevisionOutcome = latestRevisionOutcome;
      if (candidateOutcome) projectedResult.candidateOutcome = candidateOutcome;
      if (Object.keys(projectedResult).length)
        projected.result = projectedResult;
    }
  }

  if (eventType === "evaluation.result") {
    const caseResults = Array.isArray(payload.caseResults)
      ? payload.caseResults.length
      : null;
    if (caseResults !== null) projected.caseCount = caseResults;
    const invariantStatus = allowedValue(payload.invariantStatus, [
      "preserved",
      "violated",
      "not_configured",
    ] as const);
    if (invariantStatus) projected.invariantStatus = invariantStatus;
  }
  return projected;
}

function countLabel(value: unknown): string | null {
  const count = safeCount(value);
  return count === null ? null : new Intl.NumberFormat("id-ID").format(count);
}

function providerLabel(value: unknown): string | null {
  switch (value) {
    case "codex_app_server":
      return "Codex";
    case "campus_gateway":
      return "Gateway kampus";
    case "vllm_local":
      return "Senopati";
    case "claude_cli":
      return "Claude CLI";
    case "fixture":
      return "Fixture";
    default:
      return null;
  }
}

function purposeLabel(value: unknown): string | null {
  switch (value) {
    case "target":
      return "model target";
    case "optimizer":
      return "optimizer";
    case "evaluator":
      return "evaluator";
    case "auxiliary":
      return "layanan pendukung";
    case "graph_indexing":
      return "indeks graf";
    case "graph_query_model":
      return "model query graf";
    default:
      return null;
  }
}

function strategyLabel(value: unknown): string | null {
  switch (value) {
    case "auto":
      return "Auto";
    case "none":
      return "tanpa pencarian sumber";
    case "lexical":
      return "pencarian leksikal";
    case "hybrid":
      return "pencarian hibrida";
    case "graph":
      return "GraphRAG";
    case "full_context":
      return "konteks sumber penuh";
    default:
      return null;
  }
}

function retrievalFallbackLabel(value: unknown): string | null {
  switch (value) {
    case "auto_graph_unavailable_at_enqueue":
      return "Tidak ada snapshot GraphRAG yang cocok saat run dibuat; Auto memakai retrieval hybrid bila embedding siap, lalu leksikal.";
    case "auto_graph_unavailable_at_worker_preflight":
      return "Snapshot GraphRAG tidak lagi cocok saat run dimulai; Auto memakai retrieval hybrid bila embedding siap, lalu leksikal.";
    case "auto_graph_unavailable_during_retrieval":
      return "Snapshot GraphRAG berubah saat pencarian; Auto beralih ke retrieval hybrid bila embedding siap, lalu leksikal.";
    case "workspace_target_preflight":
      return "Server menyiapkan bukti sumber terpilih sebelum Senopati menjawab.";
    case "senopati_selected_lexical":
      return "Senopati memilih pencarian leksikal dari opsi Auto.";
    case "senopati_selected_hybrid":
      return "Senopati memilih retrieval hybrid dari opsi Auto.";
    case "senopati_selected_graph":
      return "Senopati memilih GraphRAG dari opsi Auto.";
    case "senopati_skipped_retrieval":
      return "Senopati tidak memerlukan pencarian sumber.";
    case "no_sources_selected":
      return "Tidak ada dokumen sumber yang dipilih, jadi tidak ada konteks dokumen tambahan yang dimasukkan.";
    case "source_selection_not_current_in_project":
      return "Pilihan sumber sudah tidak cocok dengan versi proyek saat ini; konteks dokumen tidak digunakan.";
    case "source_permission_not_granted":
      return "Izin berbagi sumber belum tersedia; konteks dokumen tidak dikirim.";
    case "selected_snapshot_not_found":
    case "no_active_snapshot":
      return "Snapshot GraphRAG tidak tersedia; pencarian leksikal digunakan sebagai fallback.";
    case "selected_snapshot_stale_or_unavailable":
    case "active_snapshot_stale":
      return "Snapshot GraphRAG sudah kedaluwarsa; pencarian leksikal digunakan sebagai fallback.";
    case "selected_sources_not_in_snapshot":
      return "Sebagian sumber belum tercakup di GraphRAG; pencarian leksikal digunakan sebagai fallback.";
    case "no_current_sources_selected":
      return "Tidak ada sumber aktif untuk GraphRAG; pencarian leksikal digunakan sebagai fallback.";
    case "no_lexical_graph_seed":
    case "ambiguous_entity":
      return "Entitas GraphRAG belum dapat dipastikan; pencarian leksikal digunakan sebagai fallback.";
    case "complete_path_exceeds_context_budget":
    case "no_complete_supported_path":
      return "Jalur bukti GraphRAG yang lengkap tidak tersedia; pencarian leksikal digunakan sebagai fallback.";
    case "semantic_index_not_ready":
      return "Indeks semantik belum siap untuk sumber terpilih; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_endpoint_not_configured":
      return "Endpoint embedding Senopati belum dikonfigurasi; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_credential_not_configured":
      return "Credential endpoint embedding belum dikonfigurasi; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_model_not_configured":
      return "Model embedding belum dikonfigurasi; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_endpoint_invalid":
      return "Konfigurasi endpoint embedding tidak valid; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_timeout_invalid":
      return "Batas waktu endpoint embedding tidak valid; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_configuration_invalid":
      return "Konfigurasi embedding tidak valid; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_requested_model_mismatch":
      return "Model yang merespons berbeda dari model embedding yang diminta; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_profile_invalid":
      return "Profil embedding tidak cocok dengan indeks sumber; pencarian leksikal digunakan sebagai fallback.";
    case "embedding_response_invalid":
      return "Respons vector embedding tidak valid; pencarian leksikal digunakan sebagai fallback.";
    case "knowledge_embedding_persistence_failed":
      return "Vector embedding tidak berhasil dibaca dari penyimpanan; pencarian leksikal digunakan sebagai fallback.";
    case "knowledge_embedding_job_failed":
      return "Pekerjaan indeks semantik gagal; pencarian leksikal digunakan sebagai fallback.";
    case "campus_embedding_auth_required":
      return "Credential endpoint embedding ditolak atau tidak tersedia; pencarian leksikal digunakan sebagai fallback.";
    case "campus_embedding_provider_http_error":
      return "Endpoint embedding Senopati mengalami gangguan; pencarian leksikal digunakan sebagai fallback.";
    case "campus_embedding_provider_response_invalid":
      return "Endpoint embedding Senopati mengembalikan respons yang tidak valid; pencarian leksikal digunakan sebagai fallback.";
    case "campus_embedding_provider_timeout":
      return "Endpoint embedding Senopati tidak merespons tepat waktu; pencarian leksikal digunakan sebagai fallback.";
    case "campus_embedding_provider_aborted":
      return "Permintaan embedding dibatalkan; pencarian leksikal digunakan sebagai fallback.";
    default:
      return null;
  }
}

function toolDisplayName(value: unknown): string | null {
  const name = safeToolName(value);
  return name ? tools[name].label : null;
}

function outcomeLabel(
  value: unknown,
): { title: string; summary: string } | null {
  switch (value) {
    case "candidate_ready":
      return {
        title: "Kandidat prompt siap ditinjau",
        summary: "Kandidat dan hasil uji tercatat untuk ditinjau.",
      };
    case "no_change_recommended":
      return {
        title: "Tidak ada perubahan prompt yang direkomendasikan",
        summary:
          "Hasil optimasi mencatat rekomendasi untuk mempertahankan prompt.",
      };
    case "candidate_rejected":
      return {
        title: "Kandidat prompt ditolak oleh pemeriksaan",
        summary: "Status hasil uji menandai kandidat sebagai ditolak.",
      };
    case "incomplete":
      return {
        title: "Hasil optimasi belum lengkap",
        summary: "Sebagian pemeriksaan belum menghasilkan bukti lengkap.",
      };
    case "clarification_required":
      return {
        title: "Senopati meminta klarifikasi",
        summary: "Run menunggu jawaban sebelum optimasi dilanjutkan.",
      };
    default:
      return null;
  }
}

function statusPresentation(
  value: unknown,
  remoteOutcomeMayBeUnknown = false,
): {
  title: string;
  summary: string;
} {
  switch (value) {
    case "queued":
    case "created":
      return {
        title: "Menunggu giliran",
        summary: "Permintaan Anda masuk antrean.",
      };
    case "running":
      return {
        title: "Run mulai diproses",
        summary: "Permintaan Anda mulai diproses.",
      };
    case "succeeded":
      return {
        title: "Run berhasil",
        summary: "Permintaan selesai diproses.",
      };
    case "failed":
      return {
        title: "Run gagal",
        summary: "Permintaan tidak dapat diselesaikan.",
      };
    case "cancel_requested":
      return {
        title: "Pembatalan diminta",
        summary:
          "Run menerima permintaan berhenti; status provider belum dipastikan.",
      };
    case "canceled":
      return {
        title: "Run dibatalkan",
        summary: remoteOutcomeMayBeUnknown
          ? "Run lokal berhenti; hasil remote belum dapat dipastikan."
          : "Run lokal berhenti; hasil provider hanya diketahui jika dicatat terpisah.",
      };
    case "interrupted_unknown":
      return {
        title: "Run terhenti; hasil provider belum diketahui",
        summary: "Koneksi berakhir sebelum hasil remote dapat dipastikan.",
      };
    case "paused_quota":
      return {
        title: "Run dijeda karena kuota",
        summary: "Run menunggu kuota tersedia.",
      };
    case "paused_auth_required":
      return {
        title: "Run dijeda; autentikasi diperlukan",
        summary: "Periksa koneksi provider sebelum melanjutkan.",
      };
    case "paused_awaiting_user":
      return {
        title: "Run menunggu jawaban",
        summary: "Run dijeda sampai klarifikasi dijawab.",
      };
    case "paused_action_required":
      return {
        title: "Run memerlukan tindakan",
        summary: "Periksa detail run untuk langkah berikutnya.",
      };
    default:
      return {
        title: "Status run diperbarui",
        summary: "Status baru tercatat; rincian status tidak tersedia.",
      };
  }
}

function usageMetricLabel(value: unknown): string {
  const metric = record(value);
  if (!metric) return "tidak tersedia";
  const status = allowedValue(metric.status, [
    "reported",
    "estimated",
    "unknown",
  ] as const);
  if (status === "unknown") return "tidak tersedia";
  const count = countLabel(metric.value);
  if (!status || count === null) return "tidak tersedia";
  return status === "reported" ? `${count} dilaporkan` : `${count} estimasi`;
}

function toolResultSummary(
  toolName: ToolName,
  result: Record<string, unknown> | null,
): string {
  if (
    toolName === "campus_graph_extraction" &&
    result?.status === "failed" &&
    result.remoteOutcomeUnknown === true
  )
    return "Ekstraksi graf gagal; hasil remote belum dapat dipastikan.";
  if (result?.executionStatus === "failed" || result?.status === "failed")
    return "Tool gagal saat dijalankan; detail kegagalan tidak dicatat.";
  if (toolName === "campus_graph_extraction" && result?.status === "succeeded")
    return "Ekstraksi graf selesai; hasil tercatat untuk diproses.";
  if (toolName === "call_codex_target" && result?.available === true) {
    const responseCharacters = countLabel(result.responseCharacters);
    return `Senopati mengembalikan jawaban${responseCharacters !== null ? ` sepanjang ${responseCharacters} karakter` : ""}; isi jawaban tidak ditampilkan.`;
  }
  if (
    toolName === "call_codex_target" &&
    result?.status === "target_call_limit_reached"
  )
    return "Senopati tidak diminta menjawab karena batas pemanggilan sudah tercapai.";
  if (toolName === "call_codex_target" && result?.available === false) {
    if (result.status === "target_not_configured")
      return "Senopati tidak diminta menjawab karena belum dikonfigurasi.";
    if (result.status === "target_not_verified")
      return "Senopati tidak diminta menjawab karena koneksinya belum terverifikasi.";
    return "Senopati tidak diminta menjawab karena tidak tersedia.";
  }
  if (!result) return "Tool selesai; ringkasan hasil tidak tersedia.";
  if (toolName === "search_graph_entities") {
    const evidenceCount = countLabel(result.evidenceCount);
    const pathCount = countLabel(result.pathCount);
    if (evidenceCount !== null || pathCount !== null)
      return `GraphRAG menemukan ${pathCount ?? "jumlah jalur tidak tercatat"} jalur dan ${evidenceCount ?? "jumlah bukti tidak tercatat"} kutipan berbasis versi sumber.`;
  }
  if (toolName === "search_verified_memory") {
    const available = result.available === true;
    const reason = verifiedMemoryReasonLabel(result.reason);
    const resultCount = countLabel(result.resultCount);
    const truncated = result.truncated === true;
    if (!available) {
      return reason
        ? `Memori terverifikasi tidak tersedia: ${reason}.`
        : "Memori terverifikasi tidak tersedia untuk run ini.";
    }
    if (resultCount === "0") {
      if (reason === "batas ukuran konteks tercapai")
        return "Memori terverifikasi tidak masuk ke konteks karena batas ukuran tercapai.";
      if (reason === "tidak ada hasil yang cocok")
        return "Tidak ada memori terverifikasi yang cocok dengan pencarian.";
      return "Pencarian tidak menghasilkan memori terverifikasi.";
    }
    return `Memuat ${resultCount ?? "jumlah tidak tercatat"} memori terverifikasi${truncated ? "; sebagian hasil dipotong oleh batas konteks" : ""}.`;
  }
  const resultCount = countLabel(result.resultCount);
  if (resultCount !== null) return `Hasil memuat ${resultCount} item.`;
  if (toolName === "traverse_graph") {
    const nodes = countLabel(result.nodeCount);
    const edges = countLabel(result.edgeCount);
    if (nodes !== null || edges !== null)
      return `Graf menelusuri ${nodes ?? "jumlah node tidak tercatat"} node dan ${edges ?? "jumlah relasi tidak tercatat"} relasi.`;
  }
  if (toolName === "analyze_history") {
    const findings = countLabel(result.findingsCount);
    const messages = countLabel(result.messageCount);
    if (findings !== null || messages !== null)
      return `${findings ?? "Temuan tidak tercatat"} temuan dari ${messages ?? "jumlah pesan tidak tercatat"} pesan.`;
  }
  if (toolName === "validate_candidate" && typeof result.valid === "boolean")
    return result.valid
      ? "Kandidat memenuhi pemeriksaan yang dijalankan."
      : "Kandidat tidak memenuhi pemeriksaan yang dijalankan.";
  if (toolName === "evaluate_subset") {
    const passed = countLabel(result.passedChecks);
    const total = countLabel(result.totalChecks);
    if (passed !== null && total !== null)
      return `${passed} dari ${total} pemeriksaan lolos.`;
  }
  if (toolName === "estimate_tokens") {
    const estimate = countLabel(result.estimatedTokens);
    return estimate === null
      ? "Perkiraan token tidak tersedia."
      : `Perkiraan hasil: ${estimate} token.`;
  }
  return "Tool selesai; ringkasan hasil tidak tersedia.";
}

function verifiedMemoryReasonLabel(value: unknown): string | null {
  const reason = allowedValue(value, [
    "frozen_source_scope_mismatch",
    "frozen_sources_stale",
    "query_required",
    "no_matching_verified_memories",
    "context_budget_exceeded",
  ] as const);
  if (!reason) return null;
  const labels: Record<typeof reason, string> = {
    frozen_source_scope_mismatch: "cakupan sumber run tidak cocok",
    frozen_sources_stale: "versi sumber run sudah berubah",
    query_required: "kueri pencarian kosong",
    no_matching_verified_memories: "tidak ada hasil yang cocok",
    context_budget_exceeded: "batas ukuran konteks tercapai",
  };
  return labels[reason];
}

function detail(
  label: string,
  value: string | null | undefined,
): RunActivityDetail | null {
  return value ? { label, value } : null;
}

function analysisOutcomeLabel(value: unknown): string | null {
  switch (value) {
    case "tool_calls_selected":
      return "Memilih tool untuk langkah berikutnya";
    case "candidate_proposed":
      return "Mengusulkan kandidat prompt";
    case "no_change_recommended":
      return "Merekomendasikan prompt tidak diubah";
    case "clarification_required":
      return "Meminta klarifikasi sebelum melanjutkan";
    case "final_answer":
      return "Menyiapkan jawaban dari hasil yang tersedia";
    case "finished":
      return "Menyelesaikan langkah agen";
    case "continue":
      return "Melanjutkan analisis";
    default:
      return null;
  }
}

function analysisInputDetails(value: unknown): RunActivityDetail[] {
  const input = record(value);
  if (!input) return [];
  const details: Array<RunActivityDetail | null> = [];
  const requestCharacters = countLabel(input.requestCharacters);
  const requestFingerprint = safeFingerprint(input.requestFingerprint);
  if (requestCharacters !== null) {
    details.push(
      detail(
        "Input model",
        `${requestCharacters} karakter; teks prompt disembunyikan.`,
      ),
    );
  }
  if (requestFingerprint)
    details.push(detail("Fingerprint input", `SHA-256 ${requestFingerprint}`));

  for (const [key, label] of [
    ["promptCharacters", "Prompt awal"],
    ["objectiveCharacters", "Arahan tambahan"],
    ["invariantCount", "Aturan penting"],
    ["testCaseCount", "Contoh uji"],
    ["baselineResultCount", "Hasil prompt awal"],
    ["evaluationEvidenceCount", "Bukti evaluasi"],
    ["selectedSourceCount", "Sumber terpilih"],
    ["historySummaryCount", "Ringkasan riwayat"],
    ["clarificationCount", "Klarifikasi"],
  ] as const) {
    const count = countLabel(input[key]);
    if (count !== null) {
      const suffix = key.endsWith("Characters") ? " karakter" : " item";
      details.push(detail(label, `${count}${suffix}`));
    }
  }
  const retrievalStrategy = strategyLabel(input.retrievalStrategy);
  if (retrievalStrategy)
    details.push(detail("Strategi pencarian", retrievalStrategy));
  if (typeof input.targetAvailable === "boolean") {
    details.push(
      detail(
        "Model penjawab",
        input.targetAvailable ? "tersedia" : "tidak tersedia",
      ),
    );
  }
  const targetModel = safeModel(input.targetModel);
  if (targetModel) details.push(detail("Model target", targetModel));

  if (Array.isArray(input.priorToolResults)) {
    const priorResults = input.priorToolResults.flatMap((value) => {
      const item = record(value);
      const toolName = safeAgentToolName(item?.toolName);
      if (!item || !toolName) return [];
      const resultSummary = record(item.resultSummary);
      const resultText = resultSummary
        ? toolResultSummary(toolName, resultSummary)
        : "hasil tercatat";
      return [`${tools[toolName].label}: ${resultText}`];
    });
    if (priorResults.length)
      details.push(
        detail("Hasil tool yang dianalisis", priorResults.join(" · ")),
      );
  }
  return details.filter((item): item is RunActivityDetail => item !== null);
}

function optimizationDecisionLabel(value: unknown): string | null {
  return value === "no_change"
    ? "Senopati merekomendasikan prompt dipertahankan tanpa perubahan."
    : null;
}

function toolArgumentDetails(
  toolName: ToolName,
  value: unknown,
): RunActivityDetail[] {
  const args = record(value);
  if (!args) return [];
  const details: Array<RunActivityDetail | null> = [];
  const queryCharacters = countLabel(args.queryCharacters);
  const queryFingerprint = safeFingerprint(args.queryFingerprint);
  const promptCharacters = countLabel(args.promptCharacters);
  const promptFingerprint = safeFingerprint(args.promptFingerprint);
  const limit = countLabel(args.limit);
  if (queryCharacters !== null)
    details.push(detail("Panjang kueri", `${queryCharacters} karakter`));
  if (queryFingerprint)
    details.push(detail("Fingerprint kueri", `SHA-256 ${queryFingerprint}`));
  if (promptCharacters !== null)
    details.push(detail("Input prompt", `${promptCharacters} karakter`));
  if (promptFingerprint)
    details.push(detail("Fingerprint prompt", `SHA-256 ${promptFingerprint}`));
  if (limit !== null) details.push(detail("Batas hasil", limit));

  const countDetails: Partial<Record<ToolName, readonly [string, string][]>> = {
    analyze_history: [["messageCount", "Pesan yang dianalisis"]],
    search_knowledge: [["sourceCount", "Sumber yang dicari"]],
    validate_candidate: [
      ["candidateCharacters", "Panjang kandidat"],
      ["invariantCount", "Aturan yang diperiksa"],
    ],
    evaluate_subset: [["developmentCaseCount", "Kasus yang diuji"]],
    search_graph_entities: [["limit", "Batas entitas"]],
    traverse_graph: [
      ["seedCount", "Entitas awal"],
      ["maxHops", "Maksimum langkah"],
      ["maxNodes", "Maksimum node"],
    ],
    get_graph_evidence: [["assertionCount", "Pernyataan yang diperiksa"]],
    get_source: [],
    estimate_tokens: [["textCharacters", "Panjang teks"]],
    inspect_capabilities: [],
    search_verified_memory: [],
    get_graph_status: [],
    campus_graph_extraction: [],
    call_codex_target: [],
  };
  for (const [key, label] of countDetails[toolName] ?? []) {
    const count = countLabel(args[key]);
    if (count !== null) details.push(detail(label, count));
  }
  return details.filter((item): item is RunActivityDetail => item !== null);
}

function getEventProvider(
  eventType: string,
  payload: Record<string, unknown>,
  context: RunActivityContext,
): string | null {
  const fromEvent = providerLabel(payload.provider);
  if (fromEvent) return fromEvent;
  const isGraphBuildToolEvent =
    (eventType === "tool.started" || eventType === "tool.completed") &&
    payload.toolName === "campus_graph_extraction";
  if (
    !["usage.snapshot", "run.completed", "run.failed"].includes(eventType) &&
    !(eventType === "agent.action" && payload.phase === "target_test") &&
    !isGraphBuildToolEvent
  )
    return null;
  return (
    providerLabel(context.provider) ??
    (context.providerLabel &&
    ["Codex", "Senopati", "Gateway kampus", "Claude CLI", "Fixture"].includes(
      context.providerLabel,
    )
      ? context.providerLabel
      : null)
  );
}

function getEventModel(
  eventType: string,
  payload: Record<string, unknown>,
  context: RunActivityContext,
): string | null {
  const fromEvent =
    safeModel(payload.responseModel) ??
    safeModel(payload.model) ??
    safeModel(payload.resolvedModel) ??
    safeModel(payload.requestedModel);
  if (fromEvent) return fromEvent;
  if (
    !["usage.snapshot", "run.completed", "run.failed"].includes(eventType) &&
    !(eventType === "agent.action" && payload.phase === "target_test")
  )
    return null;
  if (eventType === "agent.action" && payload.phase !== "target_test")
    return null;
  return safeModel(context.model);
}

function formatTime(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    return null;
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

export function describeRunActivity(
  event: RunActivityEvent,
  context: RunActivityContext = {},
): RunActivityPresentation {
  const payload = projectRunActivityPayload(event.eventType, event.payload);
  const details: Array<RunActivityDetail | null> = [];
  const provider = getEventProvider(event.eventType, payload, context);
  const model = getEventModel(event.eventType, payload, context);
  const purpose = purposeLabel(payload.purpose ?? context.purpose);
  const phase = payload.phase;
  const toolName = safeToolName(payload.toolName);
  let title = "Peristiwa run belum dikenali";
  let summary =
    "Jenis aktivitas ini belum dikenali. Isi payload tidak ditampilkan.";
  let visibleToolName: string | undefined;
  let toolState: RunActivityPresentation["toolState"];
  let selectedToolNames: string[] | undefined;

  switch (event.eventType) {
    case "run.enqueue":
      ({ title, summary } = statusPresentation(payload.status ?? "queued"));
      break;
    case "run.status":
      ({ title, summary } = statusPresentation(
        payload.status,
        payload.remoteOutcomeMayBeUnknown === true,
      ));
      break;
    case "agent.action": {
      const selectedTools = Array.isArray(payload.selectedTools)
        ? payload.selectedTools
            .map(toolDisplayName)
            .filter((value): value is string => Boolean(value))
        : [];
      switch (phase) {
        case "knowledge_retrieval": {
          const requestedStrategy = strategyLabel(payload.strategyRequested);
          const usedStrategy = strategyLabel(payload.strategyUsed);
          const evidenceCount = countLabel(payload.evidenceCount);
          const pathCount = countLabel(payload.pathCount);
          const tokenCount = countLabel(payload.estimatedContextTokens);
          const elapsedMs = countLabel(payload.elapsedMs);
          const fallback = retrievalFallbackLabel(payload.fallbackReason);
          const reason = retrievalFallbackLabel(payload.retrievalReason);
          title = "Menyiapkan konteks jawaban";
          summary =
            fallback ??
            reason ??
            (usedStrategy
              ? `Memakai ${usedStrategy}${evidenceCount !== null ? ` dan menemukan ${evidenceCount} bukti sumber` : ""}${usedStrategy === "GraphRAG" && pathCount !== null ? ` melalui ${pathCount} jalur relasi` : ""}.`
              : "Memeriksa konteks sumber yang tersedia untuk jawaban.");
          if (requestedStrategy)
            details.push(detail("Pencarian yang diminta", requestedStrategy));
          if (usedStrategy)
            details.push(detail("Pencarian yang dipakai", usedStrategy));
          if (reason) details.push(detail("Alasan rute", reason));
          if (evidenceCount !== null)
            details.push(detail("Bukti sumber", evidenceCount));
          if (pathCount !== null && payload.strategyUsed === "graph")
            details.push(detail("Jalur GraphRAG", pathCount));
          if (tokenCount !== null)
            details.push(
              detail("Perkiraan ukuran konteks", `${tokenCount} token`),
            );
          if (elapsedMs !== null)
            details.push(detail("Waktu pencarian", `${elapsedMs} ms`));
          break;
        }
        case "target_test": {
          title = provider ? `Memanggil ${provider}` : "Menguji prompt target";
          const subject =
            payload.subject === "baseline"
              ? "prompt awal"
              : payload.subject === "candidate"
                ? "prompt baru"
                : "prompt";
          summary = `Menguji ${subject} pada kasus uji yang tercatat.`;
          break;
        }
        case "generate_cases":
        case "cases_ready": {
          title = "Menyiapkan kasus uji";
          const count = countLabel(payload.count);
          summary = count
            ? `${count} kasus ${payload.source === "user" ? "dari pengguna" : payload.source === "generated" ? "disiapkan Senopati" : "tercatat"}.`
            : "Senopati menyiapkan contoh untuk menguji prompt.";
          break;
        }
        case "clarification_check":
          title = "Memeriksa konteks prompt";
          summary = "Senopati memeriksa kebutuhan informasi sebelum pengujian.";
          break;
        case "target_selection_resolved":
        case "target_selection_revalidated":
          title = "Memvalidasi model target";
          summary = "Memeriksa pilihan model dan effort yang tercatat.";
          break;
        case "clarification_required":
          title = "Senopati meminta klarifikasi";
          summary = "Run menunggu jawaban sebelum optimasi dilanjutkan.";
          break;
        case "optimizer_fast_path":
          title = "Prompt sederhana langsung digunakan";
          summary = "Panggilan optimizer dilewati; prompt asli diteruskan.";
          break;
        case "graph_fallback":
          title = "Beralih ke pencarian dokumen";
          summary =
            "Peta hubungan tidak tersedia. Pencarian dilanjutkan di isi dokumen.";
          break;
        case "planning":
          title = "Memeriksa permintaan";
          summary = "Senopati memeriksa pertanyaan dan sumber yang Anda pilih.";
          break;
        case "pahami":
          title = "Memahami permintaan";
          summary =
            "Senopati membaca pesan dan menyusun spesifikasi tugas sebelum menjawab.";
          break;
        case "task_spec": {
          title =
            payload.specSource === "fallback"
              ? "Spesifikasi tugas (jalur aman)"
              : "Spesifikasi tugas";
          summary =
            typeof payload.task === "string"
              ? payload.task
              : "Spesifikasi tugas tersusun.";
          details.push(detail("Jenis tugas", taskRouteLabel(payload.route)));
          details.push(
            detail("Tingkat kesulitan", difficultyLabel(payload.difficulty)),
          );
          if (typeof payload.needsDocuments === "boolean")
            details.push(
              detail(
                "Sumber",
                payload.needsDocuments
                  ? `Dicari (${countLabel(payload.searchQueryCount) ?? "0"} kueri)`
                  : "Tidak perlu",
              ),
            );
          const givenCount = countLabel(payload.givenCount);
          if (givenCount !== null && givenCount !== "0")
            details.push(detail("Data diketahui", givenCount));
          break;
        }
        case "solving":
          title =
            payload.route === "code" ? "Mengerjakan kode" : "Mengerjakan soal";
          summary =
            payload.route === "code"
              ? payload.programLanguage === "other"
                ? "Senopati menulis kode. Bahasa ini tidak dijalankan di sandbox."
                : "Senopati menulis kode lalu mengujinya dengan contoh dari pesan."
              : payload.solverMode === "thinking"
                ? "Senopati langsung memakai thinking penuh."
                : "Senopati mengerjakan soal dengan dua cara lalu mencocokkan jawabannya.";
          if (payload.route === "code") {
            details.push(
              detail("Bahasa", programLanguageLabel(payload.programLanguage)),
            );
            const tests = countLabel(payload.testCount);
            details.push(
              detail(
                "Contoh uji",
                tests && tests !== "0" ? tests : "Tidak ada",
              ),
            );
          }
          break;
        case "math_attempt": {
          title = attemptLabel(payload.attempt) ?? "Percobaan";
          if (payload.stepStatus === "started") {
            summary = "Sedang berjalan.";
            break;
          }
          summary =
            typeof payload.answer === "string"
              ? `Jawaban ${payload.answer}${payload.cut === true ? " (terpotong)" : ""}`
              : payload.cut === true
                ? "Terpotong sebelum ada jawaban."
                : "Tidak ada jawaban akhir.";
          const execs = countLabel(payload.execs);
          if (execs && execs !== "0")
            details.push(detail("Kode dijalankan", `${execs} kali`));
          const tokens = countLabel(payload.outTokens);
          if (tokens) details.push(detail("Token keluaran", tokens));
          const seconds = countLabel(payload.seconds);
          if (seconds) details.push(detail("Waktu", `${seconds} detik`));
          break;
        }
        case "math_tool":
          title = attemptLabel(payload.attempt) ?? "Percobaan";
          summary =
            payload.ok === true
              ? "Menjalankan kode Python."
              : "Kode Python gagal, hasilnya dikirim balik ke model.";
          break;
        case "math_verdict":
          title = `Lencana: ${typeof payload.badge === "string" ? payload.badge : "tercatat"}`;
          summary =
            payload.badge === "Terverifikasi"
              ? "Dua percobaan yang selesai memberi jawaban yang sama."
              : payload.badge === "Selesai penuh"
                ? "Thinking penuh selesai sebelum batas token."
                : "Belum ada kesepakatan. Periksa jawabannya.";
          if (typeof payload.answer === "string")
            details.push(detail("Jawaban", payload.answer));
          break;
        case "code_attempt": {
          title = codeModeLabel(payload.solverMode) ?? "Percobaan kode";
          if (payload.stepStatus === "started") {
            summary = "Sedang berjalan.";
            break;
          }
          const total = safeCount(payload.total);
          summary =
            payload.ok === null || payload.ok === undefined
              ? "Kode tersusun tanpa dijalankan."
              : payload.ok === true
                ? total
                  ? `Lolos ${countLabel(payload.passed)} dari ${countLabel(total)} contoh.`
                  : "Kode bisa dijalankan tanpa error."
                : total
                  ? `Lolos ${countLabel(payload.passed) ?? "0"} dari ${countLabel(total)} contoh.`
                  : "Kode kosong, tidak valid, atau error saat dijalankan.";
          const tokens = countLabel(payload.outTokens);
          if (tokens) details.push(detail("Token keluaran", tokens));
          const seconds = countLabel(payload.seconds);
          if (seconds) details.push(detail("Waktu", `${seconds} detik`));
          break;
        }
        case "code_verdict":
          title = `Lencana: ${typeof payload.badge === "string" ? payload.badge : "tercatat"}`;
          summary =
            payload.badge === "Lolos contoh"
              ? "Kode lolos semua contoh dari pesan."
              : payload.badge === "Lolos cek dasar"
                ? "Tidak ada contoh di pesan. Kode valid dan berjalan tanpa error."
                : payload.badge === "Tidak dieksekusi"
                  ? "Kode tidak dijalankan."
                  : "Kode belum lolos pemeriksaan. Periksa sebelum dipakai.";
          break;
        case "sandbox_unavailable":
          title = "Sandbox tidak tersedia";
          summary = "Kode Python tidak bisa dijalankan saat ini.";
          break;
        case "answering":
          title = "Menyusun jawaban";
          summary =
            payload.thinking === true
              ? "Senopati menjawab dengan thinking penuh."
              : "Senopati menyusun jawaban.";
          details.push(detail("Jenis tugas", taskRouteLabel(payload.route)));
          break;
        case "optimizer_decision":
        case "senopati_decision":
          title = "Senopati menganalisis hasil";
          summary = "Menentukan langkah optimasi berikutnya.";
          break;
        case "optimization_decision": {
          const decision = optimizationDecisionLabel(payload.decision);
          title = decision
            ? "Senopati merekomendasikan tanpa perubahan"
            : "Keputusan optimasi tercatat";
          summary =
            decision ?? "Keputusan optimasi tercatat tanpa ringkasan tambahan.";
          break;
        }
        case "decision":
          title =
            payload.decisionOutcome === "no_change_recommended"
              ? "Senopati merekomendasikan tanpa perubahan"
              : selectedTools.length
                ? "Senopati memilih tool"
                : "Senopati meninjau langkah berikutnya";
          summary =
            analysisOutcomeLabel(payload.decisionOutcome) ??
            (selectedTools.length
              ? `Tool terpilih: ${selectedTools.join(", ")}.`
              : "Tidak ada nama tool yang tercatat pada keputusan ini.");
          if (
            selectedTools.length &&
            payload.decisionOutcome !== "tool_calls_selected"
          )
            summary += ` Tool terpilih: ${selectedTools.join(", ")}.`;
          break;
        case "candidate.proposed":
          title = "Kandidat prompt disiapkan";
          summary =
            "Perubahan kandidat tercatat; isi prompt tidak ditampilkan.";
          break;
        case "draft_saved":
          title = "Draft prompt disimpan";
          summary =
            "Perubahan disimpan sebagai draft; prompt aktif tetap tidak berubah.";
          break;
        case "rewrite_validation":
          if (payload.decision === "deterministic_prune") {
            title = "Prompt dipangkas tanpa model";
            summary =
              "Kalimat berulang dan basa-basi dibuang; kalimat tugas dan syarat tetap utuh.";
          } else {
            title = "Rewrite diperiksa";
            summary =
              "Rewrite tidak lolos pemeriksaan, prompt asli dipakai. Isi prompt tidak ditampilkan.";
          }
          break;
        case "rewrite_review":
          title = "Pemeriksaan rewrite";
          summary =
            payload.decision === "accepted"
              ? "Pemeriksa menerima kandidat rewrite."
              : "Pemeriksa menilai kandidat rewrite. Isi prompt tidak ditampilkan.";
          break;
        case "senopati_rewrite":
        case "optimizer_rewrite":
          title = "Menyusun ulang pertanyaan";
          summary = "Senopati menyiapkan versi pertanyaan yang lebih jelas.";
          break;
        case "chunk_optimization":
          title = "Prompt panjang dipecah per bagian";
          summary =
            payload.overflowMode === "extract"
              ? "Setiap bagian diekstrak lalu digabung menjadi konteks ringkas."
              : "Setiap bagian ditulis ulang lalu digabung.";
          break;
        case "resource_planner":
          title = "Jumlah agen paralel dipilih";
          summary =
            "Jumlah bagian yang diperiksa bersamaan disesuaikan dengan kapasitas yang tersedia.";
          break;
        case "target_context_budget":
          title = "Memeriksa panjang pertanyaan";
          summary = "Memastikan pertanyaan dan kutipan muat dalam batas model.";
          break;
        case "senopati_provider_telemetry":
          title = "Pemakaian model dicatat";
          summary = "Data pemakaian penyedia model dicatat.";
          break;
        case "agent.finished":
          title = "Senopati menyelesaikan langkah";
          summary = "Langkah agen selesai.";
          break;
        default:
          title = "Aktivitas agen tercatat";
          summary = selectedTools.length
            ? `Agen menyiapkan ${selectedTools.join(", ")} untuk langkah berikutnya.`
            : "Ringkasan aksi yang aman untuk tahap ini belum tersedia.";
      }
      if (selectedTools.length) {
        details.push(detail("Tool terpilih", selectedTools.join(", ")));
        selectedToolNames = (payload.selectedTools as string[]).filter(
          (name) => safeToolName(name) !== null,
        );
      }
      const decisionOutcome = analysisOutcomeLabel(payload.decisionOutcome);
      if (decisionOutcome)
        details.push(detail("Hasil analisis", decisionOutcome));
      const modelCall = countLabel(payload.modelCall);
      if (modelCall !== null)
        details.push(detail("Panggilan model Senopati", modelCall));
      const analysisInputs = analysisInputDetails(payload.analysisInput);
      details.push(...analysisInputs);
      break;
    }
    case "agent.finished":
      title = "Senopati menyelesaikan langkah";
      summary = "Langkah agen selesai.";
      break;
    case "tool.started":
    case "tool.completed": {
      const result = record(payload.resultSummary);
      const failed =
        result?.status === "failed" || result?.executionStatus === "failed";
      toolState =
        event.eventType === "tool.started"
          ? "started"
          : failed
            ? "failed"
            : result?.available === false
              ? "unavailable"
              : "completed";
      if (toolName) {
        visibleToolName = toolName;
        const tool = tools[toolName];
        const strategy = strategyLabel(payload.retrievalStrategy);
        title =
          strategy && toolName === "search_knowledge"
            ? `${tool.label} · ${strategy}`
            : tool.label;
        if (event.eventType === "tool.started") {
          summary = tool.purpose;
          const args = record(payload.argumentsSummary);
          const sourceCount = countLabel(args?.sourceCount);
          if (toolName === "search_knowledge" && sourceCount !== null)
            summary = `${tool.purpose} ${sourceCount} sumber dipilih.`;
          if (toolName === "search_verified_memory") {
            const queryCharacters = countLabel(args?.queryCharacters);
            if (queryCharacters !== null)
              summary = `${tool.purpose} Kueri berisi ${queryCharacters} karakter.`;
          }
          details.push(
            ...toolArgumentDetails(toolName, payload.argumentsSummary),
          );
        } else {
          summary = toolResultSummary(toolName, result);
          details.push(detail("Kode", safeCode(payload.errorCode)));
          if (toolName === "call_codex_target") {
            const responseModel = safeModel(result?.responseModel);
            if (responseModel)
              details.push(detail("Model respons", responseModel));
          }
          if (toolName === "search_verified_memory" && result) {
            const resultCount = countLabel(result.resultCount);
            const reason = verifiedMemoryReasonLabel(result.reason);
            if (resultCount !== null)
              details.push(detail("Memori ditemukan", resultCount));
            if (reason) details.push(detail("Alasan", reason));
            if (typeof result.truncated === "boolean")
              details.push(
                detail(
                  "Batas konteks",
                  result.truncated ? "hasil dipotong" : "tidak terpotong",
                ),
              );
          }
        }
      } else {
        title =
          event.eventType === "tool.started"
            ? "Tool mulai dijalankan"
            : "Hasil tool tercatat";
        summary = "Nama tool tidak tersedia pada event ini.";
      }
      break;
    }
    case "usage.snapshot": {
      title = "Usage tercatat";
      const usage = record(payload.usage) ?? payload;
      const input = usageMetricLabel(usage.inputTokens);
      const output = usageMetricLabel(usage.outputTokens);
      summary = `Input: ${input} token · output: ${output} token.`;
      for (const [key, label] of [
        ["inputTokens", "Input"],
        ["outputTokens", "Output"],
        ["cacheReadTokens", "Cache dibaca"],
        ["cacheWriteTokens", "Cache ditulis"],
      ] as const) {
        const metric = usageMetricLabel(usage[key]);
        details.push(detail(label, `${metric} token`));
      }
      const completeness = allowedValue(usage.completeness, completenessValues);
      if (completeness) details.push(detail("Kelengkapan", completeness));
      break;
    }
    case "candidate.proposed":
      title = "Kandidat prompt disiapkan";
      summary =
        "Kandidat tercatat untuk ditinjau; isi prompt tidak ditampilkan.";
      break;
    case "evaluation.result": {
      title =
        payload.subject === "candidate"
          ? "Menguji prompt baru"
          : "Menguji prompt awal";
      const count = countLabel(payload.caseCount);
      summary = count
        ? `${count} kasus uji selesai dicatat.`
        : "Hasil kasus uji tercatat.";
      const invariant = allowedValue(payload.invariantStatus, [
        "preserved",
        "violated",
        "not_configured",
      ] as const);
      if (invariant) details.push(detail("Invariant", invariant));
      break;
    }
    case "run.completed": {
      const result = record(payload.result);
      const outcome = outcomeLabel(
        result?.latestRevisionOutcome ??
          result?.candidateOutcome ??
          result?.outcome ??
          result?.status,
      );
      if (outcome) {
        ({ title, summary } = outcome);
      } else if (payload.status === "failed") {
        ({ title, summary } = statusPresentation("failed"));
      } else if (payload.status === "interrupted_unknown") {
        ({ title, summary } = statusPresentation("interrupted_unknown"));
      } else if (payload.mode === "prompt_optimization") {
        title = "Evaluasi prompt selesai";
        summary = "Hasil optimasi tersimpan untuk ditinjau.";
      } else if (typeof payload.answerPresent === "boolean") {
        title = "Jawaban diterima";
        summary = payload.answerPresent
          ? `${provider ?? "Provider"} mengembalikan jawaban.`
          : "Provider selesai tanpa jawaban teks.";
      } else {
        title = "Run selesai";
        summary =
          "Event selesai tercatat; isi hasil tidak ditampilkan di timeline.";
      }
      const chat = record(payload.workspaceChat);
      if (typeof chat?.solverBadge === "string")
        details.push(detail("Lencana", chat.solverBadge));
      break;
    }
    case "run.failed": {
      const status = payload.status;
      const remoteUnknown =
        status === "interrupted_unknown" ||
        payload.remoteOutcomeKnown === false ||
        payload.remoteOutcomeUnknown === true;
      const providerSummary = providerFailureSummary(
        payload.providerDiagnostics,
        remoteUnknown,
      );
      if (status === "canceled") {
        title = "Run dibatalkan";
        summary = remoteUnknown
          ? "Run lokal berhenti; hasil remote belum dapat dipastikan."
          : "Run dibatalkan; kepastian hasil provider tidak dicatat pada event.";
        if (providerSummary) summary = `${summary} ${providerSummary}`;
      } else if (remoteUnknown) {
        title = "Run terhenti; hasil provider belum diketahui";
        summary = providerSummary
          ? `Koneksi berakhir sebelum hasil remote dapat dipastikan. ${providerSummary}`
          : "Koneksi berakhir sebelum hasil remote dapat dipastikan.";
      } else if (providerSummary) {
        ({ title, summary } = statusPresentation(status ?? "failed"));
        summary = providerSummary;
      } else {
        ({ title, summary } = statusPresentation(status ?? "failed"));
      }
      details.push(detail("Kode", safeCode(payload.errorCode)));
      const providerDiagnostics = record(payload.providerDiagnostics);
      if (providerDiagnostics) {
        const transportCode = safeProviderTransportCode(
          providerDiagnostics.transportCode,
        );
        if (transportCode) details.push(detail("Transport", transportCode));
        const responseStatus = safeCount(providerDiagnostics.responseStatus);
        if (responseStatus !== null)
          details.push(detail("Respons gateway", `HTTP ${responseStatus}`));

        const elapsedMs = safeCount(providerDiagnostics.elapsedMs);
        const elapsedLabel =
          elapsedMs === null
            ? null
            : elapsedMs < 1_000
              ? `${elapsedMs} ms`
              : `${new Intl.NumberFormat("id-ID", {
                  maximumFractionDigits: 1,
                }).format(elapsedMs / 1_000)} detik`;
        details.push(detail("Durasi request", elapsedLabel));

        const requestPhase = allowedValue(providerDiagnostics.phase, [
          "request_headers",
          "response_headers",
          "response_body",
        ] as const);
        const requestPhaseLabel =
          requestPhase === "request_headers"
            ? "Menunggu header respons"
            : requestPhase === "response_headers"
              ? "Respons HTTP diterima"
              : requestPhase === "response_body"
                ? "Membaca isi respons"
                : null;
        details.push(detail("Tahap request", requestPhaseLabel));
      }
      break;
    }
    case "optimization.clarification.requested":
      title = "Senopati meminta klarifikasi";
      summary = "Run menunggu jawaban sebelum optimasi dilanjutkan.";
      break;
    case "optimization.clarification.answered":
      title = "Klarifikasi dijawab";
      summary = "Run menerima jawaban dan dapat melanjutkan.";
      break;
    case "optimization.vote":
      title = "Penilaian hasil tersimpan";
      summary = "Keputusan penilaian tercatat.";
      break;
    case "quota.snapshot":
      title = "Status kuota diperbarui";
      summary = "Snapshot kuota tercatat.";
      break;
    case "experiment.created":
      title = "Eksperimen dicatat";
      summary = "Event eksperimen tersimpan.";
      break;
    case "experiment.decision":
      title = "Keputusan eksperimen dicatat";
      summary = "Event keputusan tersimpan.";
      break;
    case "output.delta":
      title = "Jawaban sedang diterima";
      summary =
        "Potongan output diterima; isi jawaban tidak ditampilkan di timeline.";
      break;
  }

  if (provider) details.push(detail("Provider", provider));
  if (model) details.push(detail("Model", model));
  if (purpose) details.push(detail("Tujuan", purpose));
  const reasoningEffortSelection = allowedValue(
    payload.reasoningEffortSelection,
    ["selected", "auto"] as const,
  );
  if (reasoningEffortSelection)
    details.push(
      detail(
        "Mode effort",
        reasoningEffortSelection === "auto" ? "Auto" : "Manual/default",
      ),
    );
  const reasoningEffort = allowedValue(payload.reasoningEffort, effortValues);
  if (reasoningEffort)
    details.push(
      detail(
        "Effort efektif",
        reasoningEffort === "max" ? "Maksimal" : reasoningEffort,
      ),
    );
  const effortResolution = allowedValue(
    payload.effortResolution,
    effortResolutionValues,
  );
  if (effortResolution) {
    const labels: Record<(typeof effortResolutionValues)[number], string> = {
      explicit: "Pilihan manual",
      advertised_default: "Default live yang didukung",
      first_advertised_supported: "Kemampuan live pertama yang sesuai",
      unsupported_recommendation_fallback: "Fallback yang didukung",
      model_specific_auto_policy: "Kebijakan Auto model",
      provider_default: "Default provider",
      task_aware_recommendation: "Rekomendasi tugas yang didukung",
    };
    details.push(detail("Dasar pemilihan effort", labels[effortResolution]));
  }
  if (
    phase &&
    ![
      "knowledge_retrieval",
      "decision",
      "target_test",
      "generate_cases",
      "cases_ready",
      "clarification_check",
      "target_selection_resolved",
      "target_selection_revalidated",
      "clarification_required",
      "senopati_decision",
      "candidate.proposed",
      "agent.finished",
      "draft_saved",
    ].includes(String(phase))
  )
    details.push(detail("Tahap", safePhase(phase)));
  const strategy = strategyLabel(payload.retrievalStrategy);
  if (strategy) details.push(detail("Strategi retrieval", strategy));
  if (typeof payload.turn === "number")
    details.push(detail("Putaran agen", countLabel(payload.turn)));
  if (typeof payload.modelCall === "number")
    details.push(detail("Panggilan model", countLabel(payload.modelCall)));
  if (typeof payload.attemptNumber === "number")
    details.push(detail("Percobaan", countLabel(payload.attemptNumber)));
  if (typeof payload.remoteOutcomeKnown === "boolean")
    details.push(
      detail(
        "Kepastian hasil remote",
        payload.remoteOutcomeKnown ? "diketahui" : "belum diketahui",
      ),
    );
  else if (typeof payload.remoteOutcomeUnknown === "boolean")
    details.push(
      detail(
        "Kepastian hasil remote",
        payload.remoteOutcomeUnknown ? "belum diketahui" : "diketahui",
      ),
    );
  if (typeof payload.remoteOutcomeMayBeUnknown === "boolean")
    details.push(
      detail(
        "Hasil remote",
        payload.remoteOutcomeMayBeUnknown
          ? "mungkin belum diketahui"
          : "tidak ditandai sebagai belum diketahui",
      ),
    );
  if (event.eventType.startsWith("run.") && payload.status)
    details.push(detail("Status", String(payload.status)));
  if (!eventTypes.has(event.eventType))
    details.push(detail("Jenis event", safeEventType(event.eventType)));
  const time = formatTime(event.timestamp);
  if (time) details.push(detail("Waktu", time));

  return {
    title,
    summary,
    ...(visibleToolName ? { toolName: visibleToolName } : {}),
    ...(toolState ? { toolState } : {}),
    ...(selectedToolNames ? { selectedToolNames } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    details: details.filter((item): item is RunActivityDetail => item !== null),
  };
}
