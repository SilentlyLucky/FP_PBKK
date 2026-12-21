import { parseTraceStep, type TraceStep } from "./comparison-metrics";

/**
 * Worker agen v4 menyisipkan satu langkah jejak di payload event `agent.action`
 * (field `step`). Fungsi ini memungut langkah itu dari event mentah. Langkah dengan nomor
 * sama diganti (event diulang saat sambung ulang), hasilnya selalu urut nomor.
 */
export function traceStepFromEvent(event: {
  eventType?: unknown;
  payload?: unknown;
}): TraceStep | null {
  if (event.eventType !== "agent.action") return null;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) return null;
  return parseTraceStep((payload as Record<string, unknown>).step);
}

export function mergeTraceStep(
  steps: readonly TraceStep[],
  step: TraceStep,
): TraceStep[] {
  const next = steps.filter((item) => item.n !== step.n);
  next.push(step);
  return next.sort((a, b) => a.n - b.n);
}

export function traceStepsFromEvents(
  events: readonly { eventType?: unknown; payload?: unknown }[],
): TraceStep[] {
  return events.reduce<TraceStep[]>((steps, event) => {
    const step = traceStepFromEvent(event);
    return step ? mergeTraceStep(steps, step) : steps;
  }, []);
}
