"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ProviderConnectionState } from "@promptlab/contracts";

import { AnswerMode } from "./answer-mode";
import { useOptimizerSettings } from "./optimizer-model-picker";
import { ThemeToggle } from "./theme/theme-toggle";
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
  MAIN_TARGET_NAME,
  findMainTarget,
  mainTargetModels,
  targetVerificationRequest,
  type MainTargetModel,
} from "@/lib/main-target";
import { notifyProviderStatusRefresh } from "@/lib/provider-status-refresh";
import pick from "./optimizer-model-picker.module.css";

const STATUS_TIMEOUT_MS = 10_000;

interface ProviderPayload {
  providers?: ProviderConnectionState[];
  vllmModels?: MainTargetModel[];
  message?: string;
  outcome?: string;
}

type Loaded =
  | {
      projectId: string;
      target: ProviderConnectionState | null;
      models: MainTargetModel[];
    }
  | { projectId: string; error: string };

async function readPayload(response: Response): Promise<ProviderPayload> {
  const payload: unknown = await response.json().catch(() => null);
  return payload && typeof payload === "object"
    ? (payload as ProviderPayload)
    : {};
}

/** Pengaturan PromptLab: hanya Senopati, tanpa pilihan model lain. */
export function ProviderSettings() {
  const { activeProjectId } = useProjectScope();
  const optimizer = useOptimizerSettings(activeProjectId);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    failed: boolean;
  } | null>(null);

  const load = useCallback(async (projectId: string, signal?: AbortSignal) => {
    try {
      const response = await fetch(
        "/api/providers?projectId=" + encodeURIComponent(projectId),
        {
          cache: "no-store",
          signal: signal ?? AbortSignal.timeout(STATUS_TIMEOUT_MS),
        },
      );
      const payload = await readPayload(response);
      if (!response.ok)
        throw new Error(payload.message ?? "Status Senopati tidak tersedia.");
      setLoaded({
        projectId,
        target: findMainTarget(payload.providers) ?? null,
        models: mainTargetModels(payload),
      });
    } catch (cause) {
      if (signal?.aborted) return;
      setLoaded({
        projectId,
        error:
          cause instanceof Error
            ? cause.message
            : "Status Senopati tidak tersedia.",
      });
    }
  }, []);

  useEffect(() => {
    if (!activeProjectId) return;
    const controller = new AbortController();
    void load(activeProjectId, controller.signal);
    return () => controller.abort();
  }, [activeProjectId, load]);

  const current = loaded?.projectId === activeProjectId ? loaded : null;
  const target = current && "target" in current ? current.target : null;
  const model =
    target?.requestedModel ??
    (current && "models" in current ? current.models[0]?.id : undefined) ??
    null;
  const selection = optimizer.data?.selection ?? null;
  const connection = optimizer.data?.connection ?? null;
  const plannerReady = Boolean(
    selection &&
    connection?.provider === selection.provider &&
    connection.requestedModel === selection.model &&
    connection.connectionStatus === "verified",
  );
  const ready = target?.status === "verified" && plannerReady;
  const loading =
    Boolean(activeProjectId) && (!current || optimizer.loading) && !ready;
  const unavailable =
    target?.status === "unavailable" || Boolean(current && !model);

  async function verify() {
    if (!activeProjectId || !model || verifying) return;
    setVerifying(true);
    setMessage(null);
    try {
      const response = await fetch("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(targetVerificationRequest(model, activeProjectId)),
      });
      const payload = await readPayload(response);
      const ok = response.ok && payload.outcome === "verified";
      setMessage({
        text:
          payload.message ??
          (ok
            ? `${MAIN_TARGET_NAME} siap digunakan.`
            : `${MAIN_TARGET_NAME} belum dapat diverifikasi.`),
        failed: !ok,
      });
      await Promise.all([load(activeProjectId), optimizer.refresh()]);
      notifyProviderStatusRefresh();
    } catch {
      setMessage({
        text: `${MAIN_TARGET_NAME} tidak dapat dihubungi.`,
        failed: true,
      });
    } finally {
      setVerifying(false);
    }
  }

  return (
    <section aria-label="Model Senopati" className="provider-settings">
      <Card className={pick.settingsCard}>
        <CardHeader className={pick.settingsHeader}>
          <div>
            <CardTitle>{MAIN_TARGET_NAME}</CardTitle>
            <CardDescription>
              Semua jawaban, pencarian sumber, dan pengujian di PromptLab
              dijalankan oleh {MAIN_TARGET_NAME}
              {model ? ` (${model})` : ""} di server kampus.
            </CardDescription>
          </div>
          {activeProjectId && !loading ? (
            <Badge
              variant={ready ? "success" : unavailable ? "muted" : "warning"}
            >
              {ready
                ? "Terverifikasi"
                : unavailable
                  ? "Tidak tersedia"
                  : "Belum terverifikasi"}
            </Badge>
          ) : null}
        </CardHeader>
        <CardContent className={pick.settingsBody}>
          {!activeProjectId ? (
            <p className={pick.inlineNote} role="status">
              Pilih atau buat proyek untuk memakai {MAIN_TARGET_NAME}.
            </p>
          ) : loading ? (
            <p className={pick.inlineNote} role="status">
              Memeriksa status {MAIN_TARGET_NAME}
            </p>
          ) : current && "error" in current ? (
            <p className={pick.inlineError} role="alert">
              {current.error}
            </p>
          ) : ready ? null : (
            <>
              <div className={pick.settingsActions}>
                <div className={pick.actionCopy}>
                  <span>
                    {unavailable
                      ? `${MAIN_TARGET_NAME} belum tersedia di server.`
                      : `Verifikasi ${MAIN_TARGET_NAME} untuk proyek ini sebelum mengirim pesan.`}
                  </span>
                </div>
                <div className={pick.actionButtons}>
                  <Button
                    type="button"
                    onClick={() => void verify()}
                    disabled={verifying || !model}
                  >
                    {verifying
                      ? "Memverifikasi"
                      : `Verifikasi ${MAIN_TARGET_NAME}`}
                  </Button>
                </div>
              </div>
              <p className={pick.usageNote}>
                Verifikasi mengirim dua permintaan singkat ke {MAIN_TARGET_NAME}
                .
              </p>
            </>
          )}
          {message ? (
            <p
              className={message.failed ? pick.inlineError : pick.inlineNote}
              role={message.failed ? "alert" : "status"}
              aria-live="polite"
            >
              {message.text}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <section className="agent-behavior">
        <h2>Perilaku agen</h2>
        <div>
          <span>Cara menjawab</span>
          <AnswerMode projectId={activeProjectId} />
        </div>
        <div>
          <span>Sumber yang diizinkan</span>
          <Link href="/workspace#workspace-context-sources">Pilih sumber</Link>
        </div>
        <details>
          <summary>Bagaimana mode otomatis bekerja?</summary>
          <p>
            Agen menilai apakah pertanyaan memerlukan sumber yang dipilih. Mode
            Langsung mematikan penalaran tambahan {MAIN_TARGET_NAME}. Thinking
            penuh mengaktifkannya dengan batas token server.
          </p>
        </details>
      </section>
      <div className="theme-row">
        <strong>Tampilan</strong>
        <ThemeToggle settings />
      </div>
    </section>
  );
}
