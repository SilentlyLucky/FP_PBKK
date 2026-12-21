"use client";

import { useState } from "react";

import {
  formatCount,
  formatDuration,
  type TraceKind,
  type TraceStep,
} from "@/lib/comparison-metrics";
import styles from "./agent-trace.module.css";

const KIND_LABEL: Record<TraceKind, string> = {
  router: "ROUTER",
  policy: "POLICY",
  llm: "LLM",
  tool: "TOOL",
  sandbox: "SANDBOX",
  verify: "VERIFY",
  retrieve: "RETRIEVE",
  decision: "DECISION",
  final: "FINAL",
};

const STAGES = ["Router", "Policy", "Solver", "Verify", "Final"] as const;
const STAGE_OF: Record<TraceKind, number> = {
  router: 0,
  policy: 1,
  llm: 2,
  tool: 2,
  sandbox: 2,
  retrieve: 2,
  verify: 3,
  decision: 3,
  final: 4,
};

function FlowBar({ steps, running }: { steps: TraceStep[]; running: boolean }) {
  const reached = steps.reduce(
    (max, step) => Math.max(max, STAGE_OF[step.kind]),
    -1,
  );
  return (
    <ol className={styles.flow} aria-label="Alur agen">
      {STAGES.map((name, index) => (
        <li
          key={name}
          data-state={
            index < reached || (index === reached && !running)
              ? "done"
              : index === reached
                ? "active"
                : "idle"
          }
        >
          {name}
        </li>
      ))}
    </ol>
  );
}

function Metrics({ step }: { step: TraceStep }) {
  const metrics = step.metrics;
  if (!metrics) return null;
  const parts = [
    metrics.seconds > 0 ? formatDuration(metrics.seconds * 1_000) : null,
    metrics.inputTokens !== null
      ? `${formatCount(metrics.inputTokens)} masuk`
      : null,
    metrics.outputTokens !== null
      ? `${formatCount(metrics.outputTokens)} keluar`
      : null,
  ].filter(Boolean);
  return parts.length ? (
    <span className={styles.metrics}>{parts.join(" / ")}</span>
  ) : null;
}

function Row({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className={styles.row}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function StepCard({
  step,
  technical,
}: {
  step: TraceStep;
  technical: boolean;
}) {
  return (
    <li className={styles.step} data-kind={step.kind}>
      <details open={technical}>
        <summary>
          <span className={styles.num}>{step.n}</span>
          <span className={styles.kind}>{KIND_LABEL[step.kind]}</span>
          <span className={styles.title}>{step.title}</span>
          <Metrics step={step} />
        </summary>
        <dl className={styles.body}>
          <Row label="Input" value={step.input} />
          <Row label="Proses" value={step.process} />
          <Row label="Output" value={step.output} />
        </dl>
        {step.tool ? (
          <div className={styles.tool}>
            <span className={styles.toolName}>{step.tool.name}</span>
            {step.tool.code ? <pre>{step.tool.code}</pre> : null}
            {step.tool.result ? (
              <pre className={styles.result}>{step.tool.result}</pre>
            ) : null}
          </div>
        ) : null}
        {step.metrics?.stop && step.metrics.stop !== "done" ? (
          <p className={styles.warn}>
            Berhenti karena{" "}
            {step.metrics.stop === "length"
              ? "batas token tercapai"
              : step.metrics.stop === "repeat"
                ? "keluaran berulang"
                : "melewati batas waktu"}
          </p>
        ) : null}
        {step.decision ? (
          <p className={styles.decision}>
            <b>{step.decision.choice}</b>
            <span>{step.decision.reason}</span>
          </p>
        ) : null}
      </details>
    </li>
  );
}

export function AgentTrace({
  steps,
  running,
  showFlow,
}: {
  steps: TraceStep[];
  running: boolean;
  showFlow: boolean;
}) {
  const [technical, setTechnical] = useState(true);
  if (!steps.length && !running) return null;
  return (
    <section className={styles.root} aria-label="Jejak kegiatan">
      <header className={styles.head}>
        <h4>Jejak kegiatan</h4>
        <div className={styles.toggle} role="group" aria-label="Tingkat detail">
          <button
            type="button"
            aria-pressed={!technical}
            onClick={() => setTechnical(false)}
          >
            Ringkas
          </button>
          <button
            type="button"
            aria-pressed={technical}
            onClick={() => setTechnical(true)}
          >
            Teknis
          </button>
        </div>
      </header>
      {showFlow && steps.length ? (
        <FlowBar steps={steps} running={running} />
      ) : null}
      {steps.length ? (
        <ol className={styles.list} key={technical ? "t" : "r"}>
          {steps.map((step) => (
            <StepCard key={step.n} step={step} technical={technical} />
          ))}
        </ol>
      ) : (
        <p className={styles.empty}>Menunggu langkah pertama</p>
      )}
      <p className={styles.foot}>
        Jejak dicatat dari hasil yang sudah ada. Overhead jejak: 0 token LLM
        tambahan, dan tidak masuk ke konteks model.
      </p>
    </section>
  );
}
