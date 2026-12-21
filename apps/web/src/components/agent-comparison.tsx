"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import type { ProviderConnectionState } from "@promptlab/contracts";
import { useAnswerMode } from "@/components/answer-mode";
import { useOptimizerSettings } from "@/components/optimizer-model-picker";
import { useProjectScope } from "@/components/project-scope";
import { Button } from "@/components/ui/button";
import { AgentTrace } from "@/components/agent-trace";
import { WorkspaceMessage } from "@/components/workspace-message";
import { createBrowserUuid } from "@/lib/browser-uuid";
import {
  callLabel,
  compareToBaseline,
  formatCount,
  formatDuration,
  parseComparisonResult,
  parseTraceStep,
  stopLabel,
  type ComparisonResult,
  type TraceStep,
  type Delta,
} from "@/lib/comparison-metrics";
import {
  findMainTarget,
  mainTargetModels,
  MAIN_TARGET,
  type MainTargetModel,
} from "@/lib/main-target";
import { formatAssistantTextForDisplay } from "@/lib/workspace-message-content";
import { progressStep } from "@/lib/workspace-progress";
import styles from "./agent-comparison.module.css";

const MAX_PROMPT = 10_000;
const RUN_EVENTS = [
  "run.status",
  "agent.action",
  "tool.started",
  "tool.completed",
  "usage.snapshot",
  "run.completed",
  "run.failed",
] as const;

type SideName = "baseline" | "agent";
type Phase = "idle" | "running" | "done" | "failed";

interface SideState {
  phase: Phase;
  step: string | null;
  result: ComparisonResult | null;
  error: string | null;
  steps: TraceStep[];
}

const IDLE: SideState = {
  phase: "idle",
  step: null,
  result: null,
  error: null,
  steps: [],
};

interface SavedPair {
  prompt: string;
  baselineRunId: string;
  agentRunId: string;
  startedAt: number;
}

const storageKey = (projectId: string) => `promptlab.comparison.${projectId}`;

function readSaved(projectId: string): SavedPair | null {
  try {
    const raw: unknown = JSON.parse(
      localStorage.getItem(storageKey(projectId)) ?? "null",
    );
    if (typeof raw !== "object" || raw === null) return null;
    const value = raw as Record<string, unknown>;
    if (
      typeof value.prompt === "string" &&
      typeof value.baselineRunId === "string" &&
      typeof value.agentRunId === "string" &&
      typeof value.startedAt === "number"
    )
      return value as unknown as SavedPair;
  } catch {
    // Penyimpanan peramban tidak tersedia, hasil tidak dipulihkan.
  }
  return null;
}

function failureMessage(payload: Record<string, unknown>): string {
  for (const key of ["message", "error", "reason", "code"]) {
    const value = payload[key];
    if (typeof value === "string" && value) return value;
  }
  return "Run gagal sebelum selesai.";
}

/** Mengikuti satu run lewat SSE. Event dimainkan ulang dari awal oleh server. */
function useRunSide(projectId: string | null, runId: string | null): SideState {
  const [state, setState] = useState<{ runId: string | null; side: SideState }>(
    { runId: null, side: IDLE },
  );
  useEffect(() => {
    if (!projectId || !runId) return;
    const source = new EventSource(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events`,
    );
    let lastSequence = 0;
    let stopped = false;
    const update = (patch: Partial<SideState>) =>
      setState((previous) => ({
        runId,
        side: {
          ...(previous.runId === runId ? previous.side : IDLE),
          ...patch,
        },
      }));
    update({ phase: "running" });
    const finish = () => {
      stopped = true;
      source.close();
    };
    const onEvent = (message: MessageEvent<string>) => {
      if (stopped) return;
      let value: unknown;
      try {
        value = JSON.parse(message.data);
      } catch {
        return;
      }
      if (typeof value !== "object" || value === null) return;
      const event = value as {
        sequence?: number;
        eventType?: string;
        payload?: Record<string, unknown>;
      };
      if (typeof event.sequence === "number") {
        if (event.sequence <= lastSequence) return;
        lastSequence = event.sequence;
      }
      const payload = event.payload ?? {};
      if (message.type === "run.completed") {
        const result = parseComparisonResult(payload);
        update(
          result
            ? {
                phase: "done",
                result,
                step: null,
                error: null,
                // Jejak lengkap dari server menggantikan yang diterima langsung.
                ...(result.trace.length ? { steps: result.trace } : {}),
              }
            : {
                phase: "failed",
                error: "Hasil run tidak dapat dibaca.",
                step: null,
              },
        );
        finish();
      } else if (message.type === "run.failed") {
        update({ phase: "failed", error: failureMessage(payload), step: null });
        finish();
      } else {
        if (message.type === "agent.action" && payload.phase === "step") {
          const traced = parseTraceStep(payload.step);
          if (traced)
            setState((previous) => {
              const base = previous.runId === runId ? previous.side : IDLE;
              if (base.steps.some((item) => item.n === traced.n))
                return previous;
              return {
                runId,
                side: { ...base, steps: [...base.steps, traced] },
              };
            });
          return;
        }
        const step = progressStep(message.type, payload);
        if (step) update({ step: step.label });
      }
    };
    for (const name of RUN_EVENTS) source.addEventListener(name, onEvent);
    source.addEventListener("run.stream.ended", () => {
      setState((previous) =>
        previous.runId === runId && previous.side.phase === "running"
          ? {
              runId,
              side: {
                ...previous.side,
                phase: "failed",
                error: "Run berhenti tanpa hasil.",
              },
            }
          : previous,
      );
      finish();
    });
    return finish;
  }, [projectId, runId]);
  return state.runId === runId && runId ? state.side : IDLE;
}

function useElapsed(active: boolean, startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [active]);
  return startedAt === null ? 0 : Math.max(0, now - startedAt);
}

interface MetricRow {
  title: string;
  hint: string;
  baseline: number | null;
  agent: number | null;
  format: (value: number | null) => string;
  more: string;
  less: string;
}

function MetricCard({ row }: { row: MetricRow }) {
  const delta: Delta = compareToBaseline(
    row.agent,
    row.baseline,
    row.more,
    row.less,
  );
  const max = Math.max(row.baseline ?? 0, row.agent ?? 0, 1);
  const width = (value: number | null) =>
    `${Math.max(2, Math.round(((value ?? 0) / max) * 100))}%`;
  return (
    <div className={styles.metric}>
      <div className={styles.metricHead}>
        <span className={styles.metricTitle}>{row.title}</span>
        <span className={styles.metricHint}>{row.hint}</span>
      </div>
      <dl className={styles.bars}>
        <div>
          <dt>Qwen saja</dt>
          <dd>{row.format(row.baseline)}</dd>
          <i className={styles.track}>
            <b
              className={styles.barBaseline}
              style={{ width: width(row.baseline) }}
            />
          </i>
        </div>
        <div>
          <dt>Agen</dt>
          <dd>{row.format(row.agent)}</dd>
          <i className={styles.track}>
            <b
              className={styles.barAgent}
              style={{ width: width(row.agent) }}
            />
          </i>
        </div>
      </dl>
      <p className={styles.delta} data-tone={delta.tone}>
        {delta.label}
      </p>
    </div>
  );
}

function CallTable({ result }: { result: ComparisonResult }) {
  const calls = result.metrics?.calls ?? [];
  if (!calls.length) return null;
  return (
    <details className={styles.calls}>
      <summary>Rincian {calls.length} panggilan model</summary>
      <div className={styles.tableWrap}>
        <table>
          <thead>
            <tr>
              <th scope="col">Tahap</th>
              <th scope="col" className={styles.num}>
                Masuk
              </th>
              <th scope="col" className={styles.num}>
                Keluar
              </th>
              <th scope="col" className={styles.num}>
                Waktu
              </th>
              <th scope="col">Akhir</th>
            </tr>
          </thead>
          <tbody>
            {calls.map((call, index) => (
              <tr key={`${call.label}-${index}`}>
                <th scope="row">
                  {callLabel(call.label)}
                  {call.thinking ? (
                    <span className={styles.tag}>thinking</span>
                  ) : null}
                </th>
                <td className={styles.num}>{formatCount(call.inputTokens)}</td>
                <td className={styles.num}>{formatCount(call.outputTokens)}</td>
                <td className={styles.num}>
                  {formatDuration(call.seconds * 1_000)}
                </td>
                <td>{stopLabel(call.stop)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function AnswerPanel({
  side,
  state,
  prompt,
  startedAt,
}: {
  side: SideName;
  state: SideState;
  prompt: string;
  startedAt: number | null;
}) {
  const running = state.phase === "running";
  const elapsed = useElapsed(running, startedAt);
  const result = state.result;
  const isAgent = side === "agent";
  const shown = useMemo(
    () => (result ? formatAssistantTextForDisplay(result.text, prompt) : ""),
    [result, prompt],
  );
  const statusText =
    state.phase === "running"
      ? `Berjalan ${formatDuration(elapsed)}`
      : state.phase === "done" && result?.metrics
        ? `Selesai ${formatDuration(result.metrics.elapsedMs)}`
        : state.phase === "done"
          ? "Selesai"
          : state.phase === "failed"
            ? "Gagal"
            : "Menunggu";
  return (
    <article className={styles.panel} data-side={side} aria-busy={running}>
      <header className={styles.panelHead}>
        <div>
          <h3>{isAgent ? "Agen PromptLab" : "Qwen saja"}</h3>
          <p>
            {isAgent
              ? "Pahami, bukti, solver, dan verifikasi"
              : "Satu panggilan, tanpa agen"}
          </p>
        </div>
        <span className={styles.status} data-phase={state.phase}>
          {statusText}
        </span>
      </header>
      {result && (result.badge || result.thinking) ? (
        <div className={styles.chips}>
          {result.badge ? (
            <span className={styles.chipBadge}>{result.badge}</span>
          ) : null}
          {result.kind ? (
            <span className={styles.chip}>
              {result.kind === "math" ? "Matematika" : "Kode"}
            </span>
          ) : null}
          {result.thinking ? (
            <span className={styles.chip}>Thinking</span>
          ) : null}
        </div>
      ) : null}
      <div className={styles.panelBody}>
        {state.phase === "failed" ? (
          <p className={styles.error} role="alert">
            {state.error}
          </p>
        ) : result ? (
          <WorkspaceMessage content={shown} className={styles.answer} />
        ) : (
          <p className={styles.waiting}>
            {state.step ?? "Menunggu model menjawab"}
            <span className={styles.dots} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </p>
        )}
      </div>
      <AgentTrace steps={state.steps} running={running} showFlow={isAgent} />
      {result ? <CallTable result={result} /> : null}
    </article>
  );
}

export function AgentComparison() {
  const { activeProjectId } = useProjectScope();
  const optimizer = useOptimizerSettings(activeProjectId);
  const { mode, save: saveMode } = useAnswerMode(activeProjectId);
  const [providers, setProviders] = useState<ProviderConnectionState[]>([]);
  const [models, setModels] = useState<MainTargetModel[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [pair, setPair] = useState<SavedPair | null>(null);
  const restoredFor = useRef<string | null>(null);

  useEffect(() => {
    if (!activeProjectId) return;
    const controller = new AbortController();
    void fetch(
      `/api/providers?projectId=${encodeURIComponent(activeProjectId)}`,
      {
        cache: "no-store",
        signal: controller.signal,
      },
    )
      .then(async (response) => {
        const payload = (await response.json()) as {
          providers?: ProviderConnectionState[];
          vllmModels?: MainTargetModel[];
        };
        if (!response.ok) throw new Error("providers");
        setProviders(payload.providers ?? []);
        setModels(mainTargetModels(payload));
        setProvidersLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProvidersLoaded(true);
      });
    return () => controller.abort();
  }, [activeProjectId]);

  useEffect(() => {
    if (!activeProjectId || restoredFor.current === activeProjectId) return;
    restoredFor.current = activeProjectId;
    const saved = readSaved(activeProjectId);
    const timer = window.setTimeout(() => {
      if (saved) {
        setPair(saved);
        setText(saved.prompt);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeProjectId]);

  const baseline = useRunSide(activeProjectId, pair?.baselineRunId ?? null);
  const agent = useRunSide(activeProjectId, pair?.agentRunId ?? null);

  const target = findMainTarget(providers);
  const targetModel = models.find(
    (model) => model.id === target?.requestedModel,
  );
  const selection = optimizer.data?.selection ?? null;
  const connection = optimizer.data?.connection ?? null;
  const optimizerReady = Boolean(
    selection &&
    connection?.provider === selection.provider &&
    connection.requestedModel === selection.model &&
    connection.connectionStatus === "verified",
  );
  const targetReady =
    target?.status === "verified" &&
    Boolean(target.requestedModel) &&
    Boolean(targetModel);
  const loading = !providersLoaded || optimizer.loading;
  const ready = optimizerReady && targetReady;
  const running = baseline.phase === "running" || agent.phase === "running";
  const trimmed = text.trim();

  const submit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!activeProjectId || !ready || !trimmed || submitting || running)
        return;
      setSubmitting(true);
      setFormError(null);
      try {
        const saved = await fetch(
          `/api/projects/${encodeURIComponent(activeProjectId)}/workspace/prompts`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              promptId: null,
              name: `Uji banding ${trimmed.slice(0, 80)}`,
              text: trimmed,
              parentVersionId: null,
            }),
          },
        );
        const savedPayload = (await saved.json().catch(() => null)) as {
          prompt?: { versionId?: string };
        } | null;
        const promptVersionId = savedPayload?.prompt?.versionId;
        if (!saved.ok || !promptVersionId)
          throw new Error("Prompt uji belum dapat disimpan.");
        const effort = mode === "auto" ? "" : mode;
        const create = async (engine: "agent" | "baseline") => {
          const response = await fetch(
            `/api/projects/${encodeURIComponent(activeProjectId)}/runs`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                projectId: activeProjectId,
                promptVersionId,
                provider: selection!.provider,
                requestedModel: selection!.model,
                purpose: "optimizer",
                intent: "workspace_chat",
                idempotencyKey: createBrowserUuid(),
                retrieval: { strategy: "auto", sourceIds: [] },
                workspaceChat: {
                  format: "promptlab-workspace-chat-v1",
                  engine,
                  target: {
                    provider: MAIN_TARGET,
                    requestedModel: target!.requestedModel!,
                    reasoningEffort: effort || null,
                    reasoningEffortMode: mode === "auto" ? "auto" : "selected",
                  },
                },
              }),
            },
          );
          const payload = (await response.json().catch(() => null)) as {
            run?: { id?: string };
            message?: string;
            error?: string;
          } | null;
          if (!response.ok || typeof payload?.run?.id !== "string")
            throw new Error(
              payload?.message ?? payload?.error ?? "Run belum dapat dibuat.",
            );
          return payload.run.id;
        };
        const [baselineRunId, agentRunId] = await Promise.all([
          create("baseline"),
          create("agent"),
        ]);
        const next: SavedPair = {
          prompt: trimmed,
          baselineRunId,
          agentRunId,
          startedAt: Date.now(),
        };
        try {
          localStorage.setItem(
            storageKey(activeProjectId),
            JSON.stringify(next),
          );
        } catch {
          // Hasil tetap tampil, hanya tidak bertahan setelah muat ulang.
        }
        setPair(next);
      } catch (cause) {
        setFormError(
          cause instanceof Error
            ? cause.message
            : "Perbandingan gagal dimulai.",
        );
      } finally {
        setSubmitting(false);
      }
    },
    [
      activeProjectId,
      mode,
      ready,
      running,
      selection,
      submitting,
      target,
      trimmed,
    ],
  );

  const bothDone = baseline.phase === "done" && agent.phase === "done";
  const bm = baseline.result?.metrics ?? null;
  const am = agent.result?.metrics ?? null;
  const rows: MetricRow[] = [
    {
      title: "Waktu",
      hint: "Dari mulai sampai jawaban",
      baseline: bm?.elapsedMs ?? null,
      agent: am?.elapsedMs ?? null,
      format: (value) =>
        value === null ? "tidak tersedia" : formatDuration(value),
      more: "lebih lama",
      less: "lebih cepat",
    },
    {
      title: "Token masuk",
      hint: "Prompt yang dikirim ke model",
      baseline: bm?.inputTokens ?? null,
      agent: am?.inputTokens ?? null,
      format: formatCount,
      more: "lebih banyak",
      less: "lebih sedikit",
    },
    {
      title: "Token keluar",
      hint: "Hasil tulisan model, termasuk thinking",
      baseline: bm?.outputTokens ?? null,
      agent: am?.outputTokens ?? null,
      format: formatCount,
      more: "lebih banyak",
      less: "lebih sedikit",
    },
    {
      title: "Panggilan model",
      hint: "Berapa kali Qwen dipanggil",
      baseline: bm?.modelCalls ?? null,
      agent: am?.modelCalls ?? null,
      format: formatCount,
      more: "lebih banyak",
      less: "lebih sedikit",
    },
  ];

  const blocker = !activeProjectId
    ? "Pilih proyek terlebih dahulu."
    : loading
      ? null
      : !ready
        ? "Koneksi Senopati belum terverifikasi."
        : null;
  const started = pair !== null;

  return (
    <section className={styles.root} aria-labelledby="comparison-title">
      <header className={styles.intro}>
        <div>
          <h2 id="comparison-title">Qwen saja melawan agen</h2>
          <p>
            Satu prompt dikirim dua kali ke Qwen yang sama. Sisi pertama tanpa
            agen sama sekali. Sisi kedua memakai agen PromptLab dengan solver
            dan verifikasi. Hasil, waktu, dan token tampil berdampingan.
          </p>
        </div>
      </header>

      <form className={styles.form} onSubmit={submit}>
        <label htmlFor="comparison-input">Prompt yang diuji</label>
        <textarea
          id="comparison-input"
          value={text}
          maxLength={MAX_PROMPT}
          rows={5}
          placeholder="Tulis soal, pertanyaan, atau tugas kode. Contoh: Berapa banyak bilangan bulat positif n sehingga n^2 + 19n + 99 kuadrat sempurna?"
          onChange={(event) => setText(event.target.value)}
          disabled={submitting || running}
        />
        <div className={styles.formRow}>
          <div className={styles.modeBox}>
            <label htmlFor="comparison-mode">Cara menjawab</label>
            <select
              id="comparison-mode"
              className="answer-mode"
              value={mode}
              disabled={!activeProjectId || submitting || running}
              onChange={(event) => saveMode(event.target.value)}
            >
              <option value="auto">Otomatis</option>
              <option value="none">Langsung</option>
              <option value="thinking">Thinking penuh</option>
            </select>
          </div>
          <p className={styles.count}>
            {formatCount(text.length)} dari {formatCount(MAX_PROMPT)} karakter
          </p>
          <Button
            type="submit"
            disabled={!ready || !trimmed || submitting || running}
          >
            {submitting
              ? "Memulai"
              : running
                ? "Sedang berjalan"
                : "Bandingkan sekarang"}
          </Button>
        </div>
        <p className={styles.note}>
          {mode === "thinking"
            ? "Qwen saja memakai thinking 32.768 token. Agen memakai thinking penuh setelah Pahami."
            : "Qwen saja menjawab langsung tanpa thinking, maksimal 8.192 token, sesuai baseline benchmark. Agen memilih sendiri langkahnya."}{" "}
          Kedua sisi berjalan bersamaan di server yang sama, jadi waktu bisa
          sedikit saling memengaruhi.
        </p>
        {blocker ? (
          <p className={styles.error} role="alert">
            {blocker} <Link href="/settings">Buka Pengaturan</Link>
          </p>
        ) : null}
        {formError ? (
          <p className={styles.error} role="alert">
            {formError}
          </p>
        ) : null}
      </form>

      {started ? (
        <div className={styles.results} aria-live="polite">
          {bothDone ? (
            <div className={styles.metrics}>
              {rows.map((row) => (
                <MetricCard key={row.title} row={row} />
              ))}
            </div>
          ) : (
            <p className={styles.progressNote}>
              {running
                ? "Metrik muncul setelah kedua sisi selesai."
                : "Menunggu kedua sisi selesai untuk membandingkan."}
            </p>
          )}
          <div className={styles.panels}>
            <AnswerPanel
              side="baseline"
              state={baseline}
              prompt={pair.prompt}
              startedAt={pair.startedAt}
            />
            <AnswerPanel
              side="agent"
              state={agent}
              prompt={pair.prompt}
              startedAt={pair.startedAt}
            />
          </div>
        </div>
      ) : (
        <p className={styles.empty}>
          Hasil perbandingan akan muncul di sini setelah Anda menjalankan
          prompt.
        </p>
      )}
    </section>
  );
}
