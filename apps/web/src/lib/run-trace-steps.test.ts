import { describe, expect, it } from "vitest";

import {
  mergeTraceStep,
  traceStepFromEvent,
  traceStepsFromEvents,
} from "./run-trace-steps";

const step = (n: number, title = `Langkah ${n}`) => ({
  eventType: "agent.action",
  payload: { mode: "workspace_chat", step: { n, kind: "llm", title } },
});

describe("run-trace-steps", () => {
  it("mengambil langkah dari event agent.action", () => {
    expect(traceStepFromEvent(step(3, "Percobaan A"))).toMatchObject({
      n: 3,
      kind: "llm",
      title: "Percobaan A",
    });
  });

  it("mengabaikan event lain dan payload tanpa langkah", () => {
    expect(traceStepFromEvent({ eventType: "run.status", payload: {} })).toBe(
      null,
    );
    expect(
      traceStepFromEvent({
        eventType: "agent.action",
        payload: { phase: "math_attempt" },
      }),
    ).toBe(null);
    expect(
      traceStepFromEvent({
        eventType: "agent.action",
        payload: { step: { n: 1, kind: "tidak-dikenal", title: "x" } },
      }),
    ).toBe(null);
    expect(traceStepFromEvent({ eventType: "agent.action" })).toBe(null);
  });

  it("mengganti nomor yang sama dan mengurutkan hasil", () => {
    const steps = traceStepsFromEvents([
      step(2),
      step(1),
      step(2, "Diulang"),
      { eventType: "usage.snapshot", payload: {} },
    ]);
    expect(steps.map((item) => item.n)).toEqual([1, 2]);
    expect(steps[1]?.title).toBe("Diulang");
  });

  it("merge tidak mengubah daftar asal", () => {
    const first = traceStepsFromEvents([step(1)]);
    const next = mergeTraceStep(first, traceStepsFromEvents([step(2)])[0]!);
    expect(first).toHaveLength(1);
    expect(next).toHaveLength(2);
  });
});
