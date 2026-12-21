"use client";

import { useState } from "react";

import {
  formatCount,
  formatDuration,
  type TraceKind,
  type TraceStep,
} from "@/lib/comparison-metrics";
import styles from "./agent-trace.module.css";

// Nama peran hanya tampilan. Semua peran berjalan dalam satu alur worker
// dan model yang sama, jejak tidak menambah panggilan LLM.
const AGENT: Record<TraceKind, { name: string; role: string }> = {
  router: {
    name: "Navigator",
    role: "Router: memahami tugas dan memilih jalur",
  },
  policy: { name: "Strategist", role: "Policy: memilih strategi solver" },
  llm: {
    name: "Solver",
    role: "Solver: model Qwen menghasilkan kandidat jawaban",
  },
  tool: {
    name: "Executor",
    role: "Tool: menjalankan kode Python untuk menghitung",
  },
  sandbox: {
    name: "Sandbox Runner",
    role: "Sandbox: menguji kode di lingkungan terisolasi",
  },
  retrieve: { name: "Scout", role: "Retriever: mencari bukti di dokumen" },
  verify: { name: "Verifier", role: "Verifier: memeriksa dan memilih jawaban" },
  decision: { name: "Arbiter", role: "Arbiter: memutuskan hasil akhir" },
  final: { name: "Composer", role: "Composer: menyusun jawaban akhir" },
};

const STAGES = [
  AGENT.router.name,
  AGENT.policy.name,
  AGENT.llm.name,
  AGENT.verify.name,
  AGENT.final.name,
] as const;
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
  const cells = [
    metrics.seconds > 0 ? formatDuration(metrics.seconds * 1_000) : "",
    metrics.inputTokens !== null
      ? `${formatCount(metrics.inputTokens)} masuk`
      : "",
    metrics.outputTokens !== null
      ? `${formatCount(metrics.outputTokens)} keluar`
      : "",
  ];
  if (!cells.some(Boolean)) return null;
  return (
    <span className={styles.metrics}>
      {cells.map((cell, index) => (
        <span key={index}>{cell}</span>
      ))}
    </span>
  );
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
  last,
}: {
  step: TraceStep;
  technical: boolean;
  last: boolean;
}) {
  return (
    <li
      className={styles.step}
      data-kind={step.kind}
      data-final={step.kind === "final" ? "true" : undefined}
      data-last={last ? "true" : undefined}
    >
      <span className={styles.node} aria-hidden="true">
        {step.n}
      </span>
      <details open={technical} className={styles.detail}>
        <summary>
          <span className={styles.title}>{step.title}</span>
          <span className={styles.agent} title={AGENT[step.kind].role}>
            {AGENT[step.kind].name}
          </span>
          <Metrics step={step} />
        </summary>
        <div className={styles.content}>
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
        </div>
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
          {steps.map((step, index) => (
            <StepCard
              key={step.n}
              step={step}
              technical={technical}
              last={index === steps.length - 1}
            />
          ))}
        </ol>
      ) : (
        <p className={styles.empty}>Menunggu langkah pertama</p>
      )}
      <p className={styles.foot}>
        Jejak dicatat dari hasil yang sudah ada dan tidak menambah panggilan
        model.
      </p>
    </section>
  );
}
