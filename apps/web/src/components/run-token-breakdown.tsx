"use client";

import { useEffect, useState } from "react";

import type { RunTokenUsage } from "@/lib/run-token-usage";
import styles from "./run-token-breakdown.module.css";

const numberFormat = new Intl.NumberFormat("id-ID");

function tokens(value: number | null) {
  return value === null ? "tidak dilaporkan" : numberFormat.format(value);
}

function seconds(value: number | null) {
  if (value === null) return "-";
  return `${(value / 1000).toLocaleString("id-ID", { maximumFractionDigits: 1 })} dtk`;
}

/**
 * Token ledger for one finished run. It loads only after the run is terminal
 * and reads the small usage endpoint, never the run outputs.
 */
export function RunTokenBreakdown({
  projectId,
  runId,
  ready,
  mode,
}: {
  projectId: string;
  runId: string;
  ready: boolean;
  mode?: "workspace_chat";
}) {
  const [usage, setUsage] = useState<RunTokenUsage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const query = mode ? `?mode=${mode}` : "";
    fetch(`/api/projects/${projectId}/runs/${runId}/usage${query}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error("USAGE_UNAVAILABLE");
        return response.json() as Promise<RunTokenUsage>;
      })
      .then((value) => {
        setUsage(value);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          void error;
          setFailed(true);
        }
      });
    return () => controller.abort();
  }, [mode, projectId, ready, runId]);

  if (!ready || (!usage && !failed) || (usage && usage.steps.length === 0)) {
    return null;
  }
  if (failed || !usage) {
    return (
      <p className={styles.note} role="status">
        Rincian token belum dapat dimuat.
      </p>
    );
  }
  const { totals } = usage;
  const partial = usage.steps.some((step) => step.partial);
  return (
    <details className={styles.breakdown}>
      <summary>
        Token: {tokens(totals.inputTokens)} masuk, {tokens(totals.outputTokens)}{" "}
        keluar
      </summary>
      <div className={styles.body}>
        <table className={styles.table}>
          <caption>Rincian token per langkah</caption>
          <thead>
            <tr>
              <th scope="col">Langkah</th>
              <th scope="col">Panggilan</th>
              <th scope="col">Masuk</th>
              <th scope="col">Dari cache</th>
              <th scope="col">Keluar</th>
              <th scope="col">Waktu</th>
            </tr>
          </thead>
          <tbody>
            {usage.steps.map((step) => (
              <tr key={step.key}>
                <th scope="row">{step.label}</th>
                <td>{numberFormat.format(step.calls)}</td>
                <td>{tokens(step.inputTokens)}</td>
                <td>{tokens(step.cacheReadTokens)}</td>
                <td>{tokens(step.outputTokens)}</td>
                <td>{seconds(step.elapsedMs)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td>{numberFormat.format(totals.calls)}</td>
              <td>{tokens(totals.inputTokens)}</td>
              <td>{tokens(totals.cacheReadTokens)}</td>
              <td>{tokens(totals.outputTokens)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
        <p className={styles.note}>
          Optimizer {tokens(totals.optimizerTokens)} token, model utama{" "}
          {tokens(totals.targetTokens)} token. Angka masuk sudah termasuk token
          dari cache.
          {partial
            ? " Sebagian panggilan tidak melaporkan semua angka dari provider."
            : ""}
        </p>
      </div>
    </details>
  );
}
