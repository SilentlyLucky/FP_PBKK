/**
 * Per-step token ledger for one run, built from its `usage.snapshot` events.
 * Each step reports provider token counts when the provider returned them and
 * marks unknown values instead of guessing.
 */

export interface RunTokenStep {
  key: string;
  label: string;
  role: "optimizer" | "target" | "other";
  calls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  elapsedMs: number | null;
  /** True when at least one call in the step did not report a metric. */
  partial: boolean;
}

export interface RunTokenUsage {
  steps: RunTokenStep[];
  totals: {
    calls: number;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    optimizerTokens: number | null;
    targetTokens: number | null;
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function metricValue(value: unknown): number | null {
  const metric = record(value);
  if (metric) {
    return metric.status === "reported" &&
      typeof metric.value === "number" &&
      Number.isFinite(metric.value)
      ? metric.value
      : null;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stepFor(
  payload: Record<string, unknown>,
  runMode: string | undefined,
): Pick<RunTokenStep, "key" | "label" | "role"> {
  const purpose = payload.purpose;
  const subject = payload.subject;
  const mode = payload.mode ?? runMode;
  if (purpose === "optimizer") {
    return mode === "workspace_chat"
      ? {
          key: "optimizer:workspace",
          label: "Optimizer menyusun prompt",
          role: "optimizer",
        }
      : payload.stage === "clarification_preflight"
        ? {
            key: "optimizer:preflight",
            label: "Optimizer memeriksa kebutuhan klarifikasi",
            role: "optimizer",
          }
        : {
            key: "optimizer:decision",
            label: "Optimizer menganalisis dan merevisi",
            role: "optimizer",
          };
  }
  if (purpose === "target") {
    if (subject === "baseline") {
      return {
        key: "target:baseline",
        label: "Model utama menguji prompt lama",
        role: "target",
      };
    }
    if (subject === "candidate") {
      return {
        key: "target:candidate",
        label: "Model utama menguji prompt baru",
        role: "target",
      };
    }
    return {
      key: "target:answer",
      label: "Model utama menjawab",
      role: "target",
    };
  }
  return { key: "other", label: "Panggilan model", role: "other" };
}

const add = (current: number | null, value: number | null) =>
  value === null ? current : (current ?? 0) + value;

export function summarizeRunTokenUsage(
  events: readonly { eventType: string; payload: unknown }[],
  options: { mode?: string | undefined } = {},
): RunTokenUsage {
  const steps = new Map<string, RunTokenStep>();
  for (const event of events) {
    if (event.eventType !== "usage.snapshot") continue;
    const payload = record(event.payload);
    if (!payload) continue;
    // Aggregate snapshots (for example the clarification preflight summary)
    // carry no per-call usage and are not model calls.
    const usage =
      record(payload.usage) ??
      ("inputTokens" in payload || "outputTokens" in payload ? payload : null);
    if (!usage) continue;
    const base = stepFor(payload, options.mode);
    const existing = steps.get(base.key);
    const step: RunTokenStep = existing ?? {
      ...base,
      calls: 0,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      elapsedMs: null,
      partial: false,
    };
    const input = metricValue(usage.inputTokens);
    const output = metricValue(usage.outputTokens);
    const cache = metricValue(usage.cacheReadTokens);
    const elapsed =
      typeof payload.elapsedMs === "number" ? payload.elapsedMs : null;
    step.inputTokens = add(step.inputTokens, input);
    step.outputTokens = add(step.outputTokens, output);
    step.cacheReadTokens = add(step.cacheReadTokens, cache);
    step.elapsedMs = add(step.elapsedMs, elapsed);
    step.partial ||= input === null || output === null;
    step.calls += 1;
    steps.set(base.key, step);
  }
  const ordered = [...steps.values()];
  const sum = (
    pick: (step: RunTokenStep) => number | null,
    filter?: RunTokenStep["role"],
  ) => {
    const values = ordered
      .filter((step) => !filter || step.role === filter)
      .map(pick)
      .filter((value): value is number => value !== null);
    return values.length
      ? values.reduce((total, value) => total + value, 0)
      : null;
  };
  const total = (step: RunTokenStep) =>
    step.inputTokens === null && step.outputTokens === null
      ? null
      : (step.inputTokens ?? 0) + (step.outputTokens ?? 0);
  return {
    steps: ordered,
    totals: {
      calls: ordered.reduce((count, step) => count + step.calls, 0),
      inputTokens: sum((step) => step.inputTokens),
      outputTokens: sum((step) => step.outputTokens),
      cacheReadTokens: sum((step) => step.cacheReadTokens),
      optimizerTokens: sum(total, "optimizer"),
      targetTokens: sum(total, "target"),
    },
  };
}
