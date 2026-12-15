import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CampusChatProvider,
  DEFAULT_CAMPUS_PROVIDER_LIMITS,
  ProviderRequestError,
  estimateCampusPromptTokenUpperBoundFromUtf8Bytes,
  type CampusRequestTelemetry,
} from "@promptlab/providers";
import {
  buildBudgetedWorkspaceChatPrompt,
  createWorkspaceKnowledgeEvidencePreview,
} from "../../apps/worker/src/workspace-chat-context.ts";
import { parseWorkspaceChatPlannerAction } from "../../apps/worker/src/workspace-chat-decision.ts";
import {
  buildWorkspaceOptimizerSystemMessage,
  workspaceChatNeedsCompareSkill,
} from "../../apps/worker/src/workspace-runtime-guidance.ts";

const MAX_LIVE_REQUESTS = 18;
const MAX_OUTPUT_TOKENS_PER_REQUEST = 128;
const MAX_LIVE_OUTPUT_TOKENS =
  MAX_LIVE_REQUESTS * MAX_OUTPUT_TOKENS_PER_REQUEST;
const MAX_LIVE_CONSERVATIVE_INPUT_TOKENS = 61_440;
const LIVE_REQUEST_TIMEOUT_MS = 45_000;
const INPUT_BUDGET_TOKENS = 12_288;

interface EvaluationSource {
  readonly id: string;
  readonly version: string;
  readonly checksum: string;
  readonly content: string;
}

interface CompactEvidence {
  readonly sourceId: string;
  readonly text: string;
}

interface EvaluationCase {
  readonly id: string;
  readonly question: string;
  readonly selectedSourceIds: readonly string[];
  readonly compactEvidence: readonly CompactEvidence[];
  readonly expected: {
    readonly mustContain: readonly string[];
    readonly citations: readonly string[];
    readonly abstained: boolean;
  };
}

interface EfficiencyFixture {
  readonly schemaVersion: 1;
  readonly fixtureId: string;
  readonly language: "id";
  readonly sources: readonly EvaluationSource[];
  readonly cases: readonly EvaluationCase[];
}

interface EvaluationAnswer {
  readonly answer: string;
  readonly citations: readonly string[];
  readonly abstained: boolean;
}

export type EfficiencyVariant =
  "baseline" | "compact" | "paginated" | "production_builder";

export interface EfficiencyPlan {
  readonly caseId: string;
  readonly variant: EfficiencyVariant;
  readonly comparisonClass:
    "synthetic_prior_comparison" | "production_builder_synthetic_evidence";
  readonly responseKind: "answer_json" | "planner_action";
  readonly allowedPlannerTools?: readonly string[];
  readonly selectedSources: readonly {
    readonly id: string;
    readonly version: string;
    readonly checksum: string;
  }[];
  readonly request: {
    readonly model: string;
    readonly purpose: "optimizer";
    readonly maxOutputTokens: number;
    readonly messages: {
      readonly role: "system" | "user";
      readonly content: string;
    }[];
  };
  readonly serializedUtf8Bytes: number;
  readonly conservativeUpperBoundTokens: number;
  readonly expected: EvaluationCase["expected"];
}

export class EfficiencyBenchmarkError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "EfficiencyBenchmarkError";
  }
}

function fixturePath(): string {
  return fileURLToPath(
    new URL("./fixtures/qwen3-14b-efficiency.json", import.meta.url),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(
  value: unknown,
  maxLength: number,
  itemMaxLength: number,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxLength &&
    value.every(
      (item) => typeof item === "string" && item.length <= itemMaxLength,
    )
  );
}

function parseFixture(value: unknown): EfficiencyFixture {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.language !== "id" ||
    typeof value.fixtureId !== "string" ||
    value.fixtureId.length > 100 ||
    !Array.isArray(value.sources) ||
    value.sources.length < 1 ||
    value.sources.length > 32 ||
    !Array.isArray(value.cases) ||
    value.cases.length < 1 ||
    value.cases.length > 12
  ) {
    throw new EfficiencyBenchmarkError("FIXTURE_INVALID");
  }
  for (const source of value.sources) {
    if (
      !isRecord(source) ||
      typeof source.id !== "string" ||
      source.id.length < 1 ||
      source.id.length > 80 ||
      typeof source.version !== "string" ||
      source.version.length < 1 ||
      source.version.length > 40 ||
      typeof source.checksum !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(source.checksum) ||
      typeof source.content !== "string" ||
      source.content.length > 20_000
    ) {
      throw new EfficiencyBenchmarkError("FIXTURE_INVALID");
    }
  }
  for (const testCase of value.cases) {
    if (
      !isRecord(testCase) ||
      typeof testCase.id !== "string" ||
      testCase.id.length < 1 ||
      testCase.id.length > 80 ||
      typeof testCase.question !== "string" ||
      testCase.question.length < 1 ||
      testCase.question.length > 1_000 ||
      !isStringArray(testCase.selectedSourceIds, 8, 120) ||
      testCase.selectedSourceIds.length < 1 ||
      !Array.isArray(testCase.compactEvidence) ||
      testCase.compactEvidence.length > 16 ||
      !isRecord(testCase.expected) ||
      !isStringArray(testCase.expected.mustContain, 8, 100) ||
      !isStringArray(testCase.expected.citations, 8, 120) ||
      typeof testCase.expected.abstained !== "boolean"
    ) {
      throw new EfficiencyBenchmarkError("FIXTURE_INVALID");
    }
    for (const evidence of testCase.compactEvidence) {
      if (
        !isRecord(evidence) ||
        typeof evidence.sourceId !== "string" ||
        evidence.sourceId.length < 1 ||
        evidence.sourceId.length > 120 ||
        typeof evidence.text !== "string" ||
        evidence.text.length < 1 ||
        evidence.text.length > 2_000
      ) {
        throw new EfficiencyBenchmarkError("FIXTURE_INVALID");
      }
    }
  }
  return value as unknown as EfficiencyFixture;
}

export function loadEfficiencyFixture(): EfficiencyFixture {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fixturePath(), "utf8")) as unknown;
  } catch {
    throw new EfficiencyBenchmarkError("FIXTURE_INVALID");
  }
  const fixture = parseFixture(parsed);
  const sourceRefs = new Set<string>();
  for (const source of fixture.sources) {
    const ref = sourceRef(source);
    if (sourceRefs.has(ref))
      throw new EfficiencyBenchmarkError("FIXTURE_SOURCE_DUPLICATE");
    sourceRefs.add(ref);
    const actual = `sha256:${createHash("sha256").update(source.content).digest("hex")}`;
    if (actual !== source.checksum)
      throw new EfficiencyBenchmarkError("FIXTURE_CHECKSUM_MISMATCH");
  }
  for (const testCase of fixture.cases) {
    const selected = selectSources(fixture.sources, testCase.selectedSourceIds);
    if (selected.length === 0)
      throw new EfficiencyBenchmarkError("FIXTURE_SELECTION_EMPTY");
    for (const evidence of testCase.compactEvidence) {
      const ref = resolveEvidenceRef(evidence.sourceId, selected);
      if (!ref)
        throw new EfficiencyBenchmarkError("FIXTURE_EVIDENCE_NOT_SELECTED");
    }
    for (const expectedRef of testCase.expected.citations) {
      if (!selected.some((source) => sourceRef(source) === expectedRef)) {
        throw new EfficiencyBenchmarkError(
          "FIXTURE_EXPECTED_CITATION_NOT_SELECTED",
        );
      }
    }
  }
  if (fixture.sources.length === 0)
    throw new EfficiencyBenchmarkError("FIXTURE_EMPTY");
  return fixture;
}

function sourceRef(source: {
  readonly id: string;
  readonly version: string;
}): string {
  return `${source.id}@${source.version}`;
}

function fixtureFingerprint(fixture: EfficiencyFixture): string {
  return createHash("sha256").update(JSON.stringify(fixture)).digest("hex");
}

function selectSources(
  sources: readonly EvaluationSource[],
  selectedSourceIds: readonly string[],
): EvaluationSource[] {
  return selectedSourceIds.flatMap((reference) => {
    if (reference.includes("@")) {
      const match = sources.find((source) => sourceRef(source) === reference);
      return match ? [match] : [];
    }
    return sources.filter((source) => source.id === reference);
  });
}

function resolveEvidenceRef(
  reference: string,
  selected: readonly EvaluationSource[],
): EvaluationSource | undefined {
  const separator = reference.lastIndexOf("@");
  if (separator > 0) {
    return selected.find((source) => sourceRef(source) === reference);
  }
  return selected.find((source) => source.id === reference);
}

function evidenceForCase(
  testCase: EvaluationCase,
  selected: readonly EvaluationSource[],
  variant: EfficiencyVariant,
): string {
  if (variant === "baseline") {
    return selected
      .map(
        (source) =>
          `${sourceRef(source)} ${source.checksum}\n${source.content}`,
      )
      .join("\n");
  }
  const excerpts = testCase.compactEvidence.map((evidence) => {
    const source = resolveEvidenceRef(evidence.sourceId, selected);
    if (!source)
      throw new EfficiencyBenchmarkError("FIXTURE_EVIDENCE_NOT_SELECTED");
    return `${sourceRef(source)} ${source.checksum}\n${evidence.text}`;
  });
  if (variant === "compact") return excerpts.join("\n");

  const pageIndex = selected
    .map((source) => `• ${sourceRef(source)} ${source.checksum}`)
    .join("\n");
  const evidencePages = excerpts
    .map((excerpt, index) => `Halaman ${index + 2}:\n${excerpt}`)
    .join("\n");
  return `Halaman 1 — indeks sumber terpilih:\n${pageIndex}\n\n${evidencePages}`;
}

function fixtureUuid(index: number): string {
  return "00000000-0000-4000-8000-" + index.toString(16).padStart(12, "0");
}

function fixtureSourceId(
  fixture: EfficiencyFixture,
  source: EvaluationSource,
): string {
  const sourceIndex = fixture.sources.indexOf(source);
  const version = Number(source.version.replace(/\D/gu, "")) || 1;
  return fixtureUuid(10 + sourceIndex * 100 + version);
}

async function buildProductionBuilderPlan(
  fixture: EfficiencyFixture,
  testCase: EvaluationCase,
  model: string,
): Promise<EfficiencyPlan> {
  const selected = selectSources(fixture.sources, testCase.selectedSourceIds);
  const sourceIds = selected.map((source) => fixtureSourceId(fixture, source));
  const caseIndex = fixture.cases.indexOf(testCase);
  const traceId = fixtureUuid(8_000 + caseIndex);
  const evidence = testCase.compactEvidence.flatMap((excerpt, index) => {
    const source = resolveEvidenceRef(excerpt.sourceId, selected);
    if (!source)
      throw new EfficiencyBenchmarkError("FIXTURE_EVIDENCE_NOT_SELECTED");
    const fixtureSourceIndex = fixture.sources.indexOf(source);
    const documentId = fixtureSourceId(fixture, source);
    const documentVersion = Number(source.version.replace(/\D/gu, "")) || 1;
    const chunkIndex = caseIndex * 16 + index + 1;
    return [
      {
        id: "fixture-evidence-" + testCase.id + "-" + index,
        kind: "chunk" as const,
        quote: excerpt.text.slice(0, 500),
        documentId,
        documentName: source.id,
        sourceRef: sourceRef(source),
        sourceMetadata: {},
        documentVersionId: fixtureUuid(
          5_000 + fixtureSourceIndex * 100 + documentVersion,
        ),
        documentVersion,
        chunkId: fixtureUuid(2_000 + chunkIndex),
        pageNumber: null,
        heading: null,
        chunkContent: excerpt.text,
        sourceChecksum: source.checksum.replace(/^sha256:/u, ""),
      },
    ];
  });
  const searchObservation = {
    resultCount: evidence.length,
    limit: 5,
    hasMore: false,
    truncated: false,
    clipping: { clippedByEvidenceLimit: 0 },
    chunkIds: evidence.map((item) => item.chunkId),
    sourceIds,
    strategy: "hybrid",
    traceIds: [traceId],
    fallbackReason: null,
    evidence: evidence.map((item) =>
      createWorkspaceKnowledgeEvidencePreview(item, traceId),
    ),
  };
  const memoryObservation = {
    available: true,
    reason: null,
    resultCount: 0,
    truncated: false,
    guidance: "No matching development observation.",
    memories: [],
  };
  const promptInput = {
    prompt: testCase.question,
    sourceIds,
    sourceSelectionRef: "sel_fixture_" + fixture.fixtureId,
    retrievalStrategy: "hybrid" as const,
    graphRetrievalAvailable: false,
    targetAvailable: true,
    targetSelection: null,
    turn: 2,
    allowSourceDetailLookup: true,
  };
  const systemMessage = buildWorkspaceOptimizerSystemMessage({
    hasSelectedSources: selected.length > 0,
    compareTask: workspaceChatNeedsCompareSkill(testCase.question),
    stage: "decision",
  });
  const budgeted = await buildBudgetedWorkspaceChatPrompt({
    prompt: promptInput,
    priorToolNames: ["search_verified_memory", "search_knowledge"],
    priorToolResults: [memoryObservation, searchObservation],
    systemMessage,
    model,
    requestedOutputTokens: MAX_OUTPUT_TOKENS_PER_REQUEST,
    limits: DEFAULT_CAMPUS_PROVIDER_LIMITS,
  });
  const messages = [
    { role: "system" as const, content: systemMessage },
    { role: "user" as const, content: budgeted.requestText },
  ];
  return {
    caseId: testCase.id,
    variant: "production_builder",
    comparisonClass: "production_builder_synthetic_evidence",
    responseKind: "planner_action",
    allowedPlannerTools: ["get_source"],
    selectedSources: selected.map(({ id, version, checksum }) => ({
      id,
      version,
      checksum,
    })),
    request: {
      model,
      purpose: "optimizer",
      maxOutputTokens: budgeted.outputTokenBudget,
      messages,
    },
    serializedUtf8Bytes: budgeted.requestBodyBytes,
    conservativeUpperBoundTokens: budgeted.estimatedInputTokenUpperBound,
    expected: testCase.expected,
  };
}

export async function buildEfficiencyPlans(
  fixture: EfficiencyFixture,
  variants: readonly EfficiencyVariant[],
  model = "qwen3:14b",
): Promise<EfficiencyPlan[]> {
  const plans: EfficiencyPlan[] = [];
  for (const variant of variants) {
    for (const testCase of fixture.cases) {
      if (variant === "production_builder") {
        plans.push(await buildProductionBuilderPlan(fixture, testCase, model));
        continue;
      }
      const selected = selectSources(
        fixture.sources,
        testCase.selectedSourceIds,
      );
      const sourceList = selected
        .map((source) => `${sourceRef(source)} ${source.checksum}`)
        .join("\n");
      const context = evidenceForCase(testCase, selected, variant);
      const messages = [
        {
          role: "system" as const,
          content:
            'Jawab hanya dari bukti pada sumber terpilih. Jangan memakai pengetahuan luar. Jika bukti tidak memuat jawaban, nyatakan tidak diketahui dan set abstained=true. Sitasi harus memakai id@versi yang disediakan. Keluarkan satu objek JSON valid dengan bentuk {"answer":string,"citations":string[],"abstained":boolean}; tanpa markdown atau field tambahan.',
        },
        {
          role: "user" as const,
          content: `Pertanyaan: ${testCase.question}\n\nSumber terpilih dan identitas versinya:\n${sourceList}\n\nKonteks ${variant}:\n${context}`,
        },
      ];
      const framing = {
        model,
        max_tokens: MAX_OUTPUT_TOKENS_PER_REQUEST,
        stream: false,
      };
      const serializedBody = JSON.stringify({ ...framing, messages });
      const conservativeUpperBoundTokens =
        estimateCampusPromptTokenUpperBoundFromUtf8Bytes(messages, framing);
      plans.push({
        caseId: testCase.id,
        variant,
        comparisonClass: "synthetic_prior_comparison",
        responseKind: "answer_json",
        selectedSources: selected.map(({ id, version, checksum }) => ({
          id,
          version,
          checksum,
        })),
        request: {
          model,
          purpose: "optimizer",
          maxOutputTokens: MAX_OUTPUT_TOKENS_PER_REQUEST,
          messages,
        },
        serializedUtf8Bytes: Buffer.byteLength(serializedBody, "utf8"),
        conservativeUpperBoundTokens,
        expected: testCase.expected,
      });
    }
  }
  if (
    plans.length === 0 ||
    plans.length > MAX_LIVE_REQUESTS ||
    plans.some(
      (plan) => plan.conservativeUpperBoundTokens > INPUT_BUDGET_TOKENS,
    ) ||
    plans.reduce(
      (total, plan) => total + plan.conservativeUpperBoundTokens,
      0,
    ) > MAX_LIVE_CONSERVATIVE_INPUT_TOKENS
  ) {
    throw new EfficiencyBenchmarkError("BENCHMARK_INPUT_BUDGET_EXCEEDED");
  }
  return plans;
}

export function validateModelAnswer(
  raw: string,
):
  | { readonly valid: true; readonly value: EvaluationAnswer }
  | { readonly valid: false } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 3 ||
      typeof parsed.answer !== "string" ||
      parsed.answer.length > 2_000 ||
      !isStringArray(parsed.citations, 8, 240) ||
      typeof parsed.abstained !== "boolean"
    ) {
      return { valid: false };
    }
    return {
      valid: true,
      value: {
        answer: parsed.answer,
        citations: parsed.citations,
        abstained: parsed.abstained,
      },
    };
  } catch {
    return { valid: false };
  }
}

export function scoreModelAnswer(
  answer: EvaluationAnswer,
  expected: EvaluationCase["expected"],
): {
  readonly factsMatch: boolean;
  readonly citationsMatch: boolean;
  readonly abstentionMatch: boolean;
  readonly pass: boolean;
} {
  const normalizedAnswer = normalizeAnswer(answer.answer);
  const factsMatch = expected.mustContain.every((fact) =>
    normalizedAnswer.includes(normalizeAnswer(fact)),
  );
  const citationsMatch =
    expected.citations.length === 0
      ? answer.citations.length === 0
      : expected.citations.every((citation) =>
          answer.citations.includes(citation),
        );
  const abstentionMatch = answer.abstained === expected.abstained;
  return {
    factsMatch,
    citationsMatch,
    abstentionMatch,
    pass: factsMatch && citationsMatch && abstentionMatch,
  };
}

function normalizeAnswer(value: string): string {
  return value.toLocaleLowerCase("id-ID").replace(/[^\p{L}\p{N}]/gu, "");
}

function readCgroupNumber(path: string): number | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

function localProcessCgroupSnapshot(): {
  readonly memoryCurrentBytes: number | null;
  readonly memoryLimitBytes: number | null;
  readonly memoryPeakBytes: number | null;
} {
  return {
    memoryCurrentBytes: readCgroupNumber("/sys/fs/cgroup/memory.current"),
    memoryLimitBytes: readCgroupNumber("/sys/fs/cgroup/memory.max"),
    memoryPeakBytes: readCgroupNumber("/sys/fs/cgroup/memory.peak"),
  };
}

function localOnlyEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["PROMPTLAB_LOCAL_ONLY", "PROMPTLAB_KNOWLEDGE_LOCAL_ONLY"].some(
    (key) =>
      env[key]?.trim().toLowerCase() === "true" || env[key]?.trim() === "1",
  );
}

function requireLiveEgressPermission(env: NodeJS.ProcessEnv): void {
  if (localOnlyEnabled(env))
    throw new EfficiencyBenchmarkError("LIVE_BLOCKED_LOCAL_ONLY");
  if (env.PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS !== "1") {
    throw new EfficiencyBenchmarkError("LIVE_EGRESS_OPT_IN_REQUIRED");
  }
}

function safeProviderDiagnostics(
  error: unknown,
): Record<string, unknown> | null {
  if (!(error instanceof ProviderRequestError) || !error.diagnostics)
    return null;
  const diagnostics = error.diagnostics;
  return {
    phase: diagnostics.phase,
    elapsedMs: diagnostics.elapsedMs,
    ...(diagnostics.responseStatus !== undefined
      ? { responseStatus: diagnostics.responseStatus }
      : {}),
    ...(diagnostics.transportCode
      ? { transportCode: diagnostics.transportCode }
      : {}),
    ...(diagnostics.responseHeadersMs !== undefined
      ? { responseHeadersMs: diagnostics.responseHeadersMs }
      : {}),
    ...(diagnostics.firstChunkMs !== undefined
      ? { firstChunkMs: diagnostics.firstChunkMs }
      : {}),
    ...(diagnostics.finishReasonSeen !== undefined
      ? { finishReasonSeen: diagnostics.finishReasonSeen }
      : {}),
    ...(diagnostics.doneMarkerSeen !== undefined
      ? { doneMarkerSeen: diagnostics.doneMarkerSeen }
      : {}),
    ...(diagnostics.outputTruncated !== undefined
      ? { outputTruncated: diagnostics.outputTruncated }
      : {}),
    ...(diagnostics.outputEmpty !== undefined
      ? { outputEmpty: diagnostics.outputEmpty }
      : {}),
  };
}

export function isLiveEgressAllowed(env: NodeJS.ProcessEnv): boolean {
  return (
    !localOnlyEnabled(env) && env.PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS === "1"
  );
}

export async function runEfficiencyBenchmark(input: {
  readonly live: boolean;
  readonly variants: readonly EfficiencyVariant[];
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>> {
  const env = input.env ?? process.env;
  const fixture = loadEfficiencyFixture();
  const initialFixtureFingerprint = fixtureFingerprint(fixture);
  const plans = await buildEfficiencyPlans(fixture, input.variants);
  const rssBefore = process.memoryUsage().rss;
  const cgroupBefore = localProcessCgroupSnapshot();
  if (!input.live) {
    return {
      schemaVersion: 1,
      mode: "deterministic_simulation",
      fixtureId: fixture.fixtureId,
      inferencePerformed: false,
      model: "qwen3:14b (not sent)",
      requestCount: plans.length,
      maxOutputTokensPerRequest: MAX_OUTPUT_TOKENS_PER_REQUEST,
      totalConservativeUpperBoundTokens: plans.reduce(
        (total, plan) => total + plan.conservativeUpperBoundTokens,
        0,
      ),
      cases: plans.map((plan) => ({
        caseId: plan.caseId,
        variant: plan.variant,
        comparisonClass: plan.comparisonClass,
        requestBuilder:
          plan.responseKind === "planner_action"
            ? "workspace_runtime_prompt_builders"
            : "synthetic_prior_comparison_renderer",
        responseKind: plan.responseKind,
        selectedSources: plan.selectedSources,
        serializedUtf8Bytes: plan.serializedUtf8Bytes,
        conservativeUpperBoundTokens: plan.conservativeUpperBoundTokens,
        exactTokenCountStatus: "not_requested",
        responseJsonValidation: "not_run",
        providerQuality: "not_run",
      })),
      localProcessRssBytes: rssBefore,
      localProcessCgroup: cgroupBefore,
      inferenceServerCgroup: {
        status: "unavailable",
        reason:
          "The authorized gateway exposes no inference cgroup; the SSH-visible Braincare vLLM service is unrelated and excluded.",
      },
      inferenceGpuMetrics: {
        status: "unavailable",
        reason: "The authorized gateway does not expose GPU metrics.",
      },
    };
  }

  requireLiveEgressPermission(env);
  const apiKey = env.PROMPTLAB_CAMPUS_API_KEY?.trim();
  const requestedModel = env.PROMPTLAB_CAMPUS_MODEL?.trim();
  if (!apiKey || !requestedModel) {
    throw new EfficiencyBenchmarkError("LIVE_CREDENTIAL_OR_MODEL_MISSING");
  }
  if (!/qwen3/i.test(requestedModel) || !/14b/i.test(requestedModel)) {
    throw new EfficiencyBenchmarkError("LIVE_REQUESTED_MODEL_MISMATCH");
  }

  const provider = new CampusChatProvider({
    apiKey,
    timeoutMs: LIVE_REQUEST_TIMEOUT_MS,
    disableThinking: true,
  });
  let peakRssBytes = rssBefore;
  const sampler = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }, 100);
  sampler.unref();
  const results: Record<string, unknown>[] = [];
  let stoppedAfterFailure = false;
  try {
    for (const plan of plans) {
      requireLiveEgressPermission(env);
      const rssAtStart = process.memoryUsage().rss;
      const cgroupAtStart = localProcessCgroupSnapshot();
      const telemetry: { current: CampusRequestTelemetry | null } = {
        current: null,
      };
      let completion: Awaited<ReturnType<typeof provider.complete>>;
      try {
        const complete =
          plan.responseKind === "planner_action"
            ? provider.completeStreaming.bind(provider)
            : provider.complete.bind(provider);
        completion = await complete(plan.request, {
          beforeRequest: () => {
            requireLiveEgressPermission(env);
            const currentFixture = loadEfficiencyFixture();
            const currentSelected = selectSources(
              currentFixture.sources,
              fixture.cases.find((testCase) => testCase.id === plan.caseId)
                ?.selectedSourceIds ?? [],
            ).map(({ id, version, checksum }) => ({ id, version, checksum }));
            if (
              currentFixture.fixtureId !== fixture.fixtureId ||
              fixtureFingerprint(currentFixture) !==
                initialFixtureFingerprint ||
              JSON.stringify(currentSelected) !==
                JSON.stringify(plan.selectedSources)
            ) {
              throw new EfficiencyBenchmarkError(
                "FIXTURE_CHANGED_BEFORE_EGRESS",
              );
            }
          },
          onTelemetry: (event) => {
            telemetry.current = event;
          },
        });
      } catch (error) {
        results.push({
          caseId: plan.caseId,
          variant: plan.variant,
          comparisonClass: plan.comparisonClass,
          responseKind: plan.responseKind,
          selectedSources: plan.selectedSources,
          outcome: "failed",
          failureCode:
            error instanceof ProviderRequestError
              ? error.code
              : error instanceof EfficiencyBenchmarkError
                ? error.code
                : "PROVIDER_ERROR",
          diagnostics: safeProviderDiagnostics(error),
          providerTelemetry: telemetry.current,
          localProcessRssBytes: {
            before: rssAtStart,
            after: process.memoryUsage().rss,
          },
          localProcessCgroup: {
            before: cgroupAtStart,
            after: localProcessCgroupSnapshot(),
          },
        });
        stoppedAfterFailure = true;
        break;
      }
      const answer = validateModelAnswer(completion.text);
      const plannerActionValid =
        plan.responseKind === "planner_action"
          ? (() => {
              try {
                parseWorkspaceChatPlannerAction(completion.text, {
                  allowedTools: [...(plan.allowedPlannerTools ?? [])],
                  targetRecommendationAvailable: false,
                });
                return true;
              } catch {
                return false;
              }
            })()
          : null;
      const responseJsonValid =
        plan.responseKind === "planner_action"
          ? plannerActionValid === true
          : answer.valid;
      const score =
        plan.responseKind === "answer_json" && answer.valid
          ? scoreModelAnswer(answer.value, plan.expected)
          : null;
      const rssAfter = process.memoryUsage().rss;
      const cgroupAfter = localProcessCgroupSnapshot();
      peakRssBytes = Math.max(peakRssBytes, rssAfter);
      results.push({
        caseId: plan.caseId,
        variant: plan.variant,
        comparisonClass: plan.comparisonClass,
        responseKind: plan.responseKind,
        selectedSources: plan.selectedSources,
        responseJsonValid,
        ...(score ? { quality: score } : {}),
        qualityAssessment:
          plan.responseKind === "planner_action"
            ? "not_assessed"
            : "synthetic_fixture_exact_match",
        reportedInputTokens:
          completion.usage.inputTokens.status === "reported"
            ? completion.usage.inputTokens.value
            : null,
        reportedOutputTokens:
          completion.usage.outputTokens.status === "reported"
            ? completion.usage.outputTokens.value
            : null,
        latencyMs: telemetry.current?.latencyMs ?? null,
        providerTokenCountStatus:
          telemetry.current?.input.tokenCountStatus ?? "unknown",
        providerRenderedPromptTokens:
          telemetry.current?.input.renderedPromptTokens ?? null,
        promptTokenDifference:
          telemetry.current?.usage.promptTokenDifference ?? null,
        localProcessRssBytes: { before: rssAtStart, after: rssAfter },
        localProcessCgroup: { before: cgroupAtStart, after: cgroupAfter },
      });
    }
  } finally {
    clearInterval(sampler);
  }

  return {
    schemaVersion: 1,
    mode: "live_provider",
    status: stoppedAfterFailure ? "partial" : "complete",
    fixtureId: fixture.fixtureId,
    inferencePerformed: true,
    provider: "campus_gateway",
    requestedModel,
    requestCount: results.length,
    requestTimeoutMs: LIVE_REQUEST_TIMEOUT_MS,
    maxOutputTokensPerRequest: MAX_OUTPUT_TOKENS_PER_REQUEST,
    maxOutputTokensTotal: MAX_LIVE_OUTPUT_TOKENS,
    totalConservativeUpperBoundTokens: plans.reduce(
      (total, plan) => total + plan.conservativeUpperBoundTokens,
      0,
    ),
    results,
    localProcessRssBytes: {
      before: rssBefore,
      after: process.memoryUsage().rss,
      peakSampled: peakRssBytes,
    },
    localProcessCgroup: {
      before: cgroupBefore,
      after: localProcessCgroupSnapshot(),
    },
    inferenceServerCgroup: {
      status: "unavailable",
      reason:
        "The authorized gateway exposes no inference cgroup; the SSH-visible Braincare vLLM service is unrelated and excluded.",
    },
    inferenceGpuMetrics: {
      status: "unavailable",
      reason: "The authorized gateway does not expose GPU metrics.",
    },
  };
}

export function parseEfficiencyBenchmarkArguments(args: readonly string[]): {
  readonly live: boolean;
  readonly variants: readonly EfficiencyVariant[];
  readonly help: boolean;
} {
  let live = false;
  let variants: readonly EfficiencyVariant[] = ["compact"];
  let help = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--live") live = true;
    else if (argument === "--all")
      variants = ["baseline", "compact", "paginated"];
    else if (argument === "--variant") {
      const value = args[index + 1];
      if (
        value !== "baseline" &&
        value !== "compact" &&
        value !== "paginated" &&
        value !== "production_builder"
      ) {
        throw new EfficiencyBenchmarkError("VARIANT_INVALID");
      }
      variants = [value];
      index += 1;
    } else if (argument === "--help") help = true;
    else throw new EfficiencyBenchmarkError("ARGUMENT_INVALID");
  }
  return { live, variants, help };
}

async function main(): Promise<void> {
  try {
    const options = parseEfficiencyBenchmarkArguments(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(
        "Usage: run-efficiency-benchmark.mts [--all | --variant baseline|compact|paginated|production_builder] [--live]\n",
      );
      return;
    }
    const result = await runEfficiencyBenchmark(options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.status === "partial") process.exitCode = 1;
  } catch (error) {
    const code =
      error instanceof EfficiencyBenchmarkError
        ? error.code
        : error instanceof Error &&
            "code" in error &&
            typeof error.code === "string"
          ? error.code.replace(/[^A-Z0-9_]/g, "").slice(0, 64) ||
            "BENCHMARK_FAILED"
          : "BENCHMARK_FAILED";
    process.stderr.write(`${JSON.stringify({ status: "blocked", code })}\n`);
    process.exitCode = 2;
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  await main();
}
