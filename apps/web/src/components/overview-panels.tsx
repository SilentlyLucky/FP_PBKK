"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { useProjectScope } from "@/components/project-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  usageProvenanceLabel,
  type AggregateUsageProvenance,
} from "@promptlab/providers/usage-provenance";
import type { UsageSnapshot } from "@promptlab/contracts";

type UsageCompleteness = "complete" | "partial" | "unknown";

interface RunSummary {
  id: string;
  purpose: string;
  provider: string;
  requestedModel: string;
  status: string;
  createdAt: string;
}

interface UsageSummary {
  id: string;
  purpose: string;
  provider: string;
  provenance: AggregateUsageProvenance;
  completeness: UsageCompleteness;
  sanitizedRawUsage: UsageSnapshot | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
}

interface OverviewSnapshot {
  projectId: string;
  runs: RunSummary[];
  usage: UsageSummary[];
  runsError: string | null;
  usageError: string | null;
}

async function readOverviewData<T>(
  path: string,
  unavailableMessage: string,
): Promise<T> {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(unavailableMessage);
  return (await response.json()) as T;
}

function formatMetric(value: number | null): string {
  return value === null
    ? "Tidak tersedia"
    : new Intl.NumberFormat("id-ID").format(value);
}

function metricStatusLabel(
  metric: UsageSnapshot["inputTokens"] | undefined,
): string {
  if (!metric) return "Provenance tidak tersimpan";
  if (metric.status === "reported") return "Dilaporkan";
  if (metric.status === "estimated") return "Estimasi";
  return "Tidak diketahui";
}

export function OverviewPanels() {
  const { activeProjectId } = useProjectScope();
  const [snapshot, setSnapshot] = useState<OverviewSnapshot>({
    projectId: "",
    runs: [],
    usage: [],
    runsError: null,
    usageError: null,
  });
  const [refreshKey, setRefreshKey] = useState(0);
  const [retrying, setRetrying] = useState<{
    projectId: string;
    refreshKey: number;
  } | null>(null);
  const isCurrent = snapshot.projectId === activeProjectId;
  const runs = isCurrent ? snapshot.runs : [];
  const usage = isCurrent ? snapshot.usage : [];
  const runsError = isCurrent ? snapshot.runsError : null;
  const usageError = isCurrent ? snapshot.usageError : null;
  const hasError = Boolean(runsError || usageError);
  const loading = Boolean(
    activeProjectId &&
    (!isCurrent ||
      (retrying?.projectId === activeProjectId &&
        retrying.refreshKey === refreshKey)),
  );

  useEffect(() => {
    let active = true;
    if (!activeProjectId) return;
    const projectId = activeProjectId;
    Promise.allSettled([
      readOverviewData<{ runs?: RunSummary[] }>(
        `/api/projects/${projectId}/runs`,
        "Daftar run tidak dapat dimuat.",
      ),
      readOverviewData<{ records?: UsageSummary[] }>(
        `/api/projects/${projectId}/usage`,
        "Data usage tidak dapat dimuat.",
      ),
    ])
      .then(([runResult, usageResult]) => {
        if (!active) return;
        setSnapshot((previous) => {
          const prior =
            previous.projectId === projectId
              ? previous
              : {
                  projectId,
                  runs: [],
                  usage: [],
                  runsError: null,
                  usageError: null,
                };
          return {
            projectId,
            runs:
              runResult.status === "fulfilled"
                ? (runResult.value.runs ?? [])
                : prior.runs,
            usage:
              usageResult.status === "fulfilled"
                ? (usageResult.value.records ?? [])
                : prior.usage,
            runsError:
              runResult.status === "rejected"
                ? "Daftar run tidak dapat dimuat. Coba lagi."
                : null,
            usageError:
              usageResult.status === "rejected"
                ? "Data usage tidak dapat dimuat. Coba lagi."
                : null,
          };
        });
      })
      .finally(() => {
        if (active)
          setRetrying((current) =>
            current?.projectId === projectId &&
            current.refreshKey === refreshKey
              ? null
              : current,
          );
      });
    return () => {
      active = false;
    };
  }, [activeProjectId, refreshKey]);

  return (
    <div className="stack">
      <Card>
        <CardHeader className="card-heading-row">
          <div>
            <CardTitle>Run terbaru</CardTitle>
            <CardDescription>
              Jejak model yang tersimpan pada proyek aktif.
            </CardDescription>
          </div>
          <div className="form-row">
            {hasError ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={loading}
                onClick={() => {
                  if (!activeProjectId) return;
                  const nextRefreshKey = refreshKey + 1;
                  setRetrying({
                    projectId: activeProjectId,
                    refreshKey: nextRefreshKey,
                  });
                  setRefreshKey(nextRefreshKey);
                }}
              >
                {loading ? "Memuat…" : "Coba lagi"}
              </Button>
            ) : null}
            <Button asChild variant="ghost" size="sm">
              <Link href="/runs">Semua run</Link>
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {runsError ? (
            <p className="error-message" role="alert">
              {runsError}
            </p>
          ) : null}
          {loading && runs.length === 0 ? (
            <div className="compact-empty" role="status">
              Memuat daftar run…
            </div>
          ) : runs.length === 0 ? (
            runsError ? null : (
              <div className="compact-empty">Belum ada run tersimpan.</div>
            )
          ) : (
            <ul className="run-list">
              {runs.slice(0, 4).map((run) => (
                <li key={run.id}>
                  <div className="run-main">
                    <span className="mono run-id">{run.id.slice(0, 8)}</span>
                    <span>{run.purpose.replaceAll("_", " ")}</span>
                  </div>
                  <div className="run-meta">
                    <span>
                      {run.provider} · {run.requestedModel}
                    </span>
                    <Badge variant="muted">{run.status}</Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Usage yang tercatat</CardTitle>
          <CardDescription>
            Token dilaporkan, estimasi dan data yang hilang dibedakan.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {usageError ? (
            <p className="error-message" role="alert">
              {usageError}
            </p>
          ) : null}
          {loading && usage.length === 0 ? (
            <div className="compact-empty" role="status">
              Memuat data usage…
            </div>
          ) : usage.length === 0 ? (
            usageError ? null : (
              <div className="compact-empty">
                Tidak tersedia · belum ada laporan usage provider.
              </div>
            )
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <caption className="sr-only">
                  Usage token per provider dan tujuan
                </caption>
                <thead>
                  <tr>
                    <th>Purpose / provider</th>
                    <th>Input</th>
                    <th>Output</th>
                    <th>Provenance</th>
                    <th>Kelengkapan</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.slice(0, 5).map((record) => (
                    <tr key={record.id}>
                      <td>
                        {record.purpose}
                        <br />
                        <span className="helper">{record.provider}</span>
                      </td>
                      <td>
                        {formatMetric(record.inputTokens)}
                        <br />
                        <span className="helper">
                          {metricStatusLabel(
                            record.sanitizedRawUsage?.inputTokens,
                          )}
                        </span>
                      </td>
                      <td>
                        {formatMetric(record.outputTokens)}
                        <br />
                        <span className="helper">
                          {metricStatusLabel(
                            record.sanitizedRawUsage?.outputTokens,
                          )}
                        </span>
                      </td>
                      <td>
                        <Badge
                          variant={
                            record.provenance === "reported" &&
                            record.completeness === "complete"
                              ? "success"
                              : record.provenance === "unknown"
                                ? "muted"
                                : "warning"
                          }
                        >
                          {usageProvenanceLabel(
                            record.provenance,
                            record.completeness,
                          )}
                        </Badge>
                      </td>
                      <td>
                        <Badge
                          variant={
                            record.completeness === "complete"
                              ? "success"
                              : record.completeness === "partial"
                                ? "warning"
                                : "muted"
                          }
                        >
                          {record.completeness === "complete"
                            ? "Lengkap"
                            : record.completeness === "partial"
                              ? "Parsial"
                              : "Tidak diketahui"}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
