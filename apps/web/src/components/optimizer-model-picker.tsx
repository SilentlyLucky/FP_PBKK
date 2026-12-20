"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";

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
import styles from "./optimizer-model-picker.module.css";
import {
  isOptimizerProviderId,
  isSafeOptimizerModelId,
  optimizerProviderLabel,
  optimizerProviderHasModelList,
  optimizerSelectionValue,
  parseOptimizerSelectionValue,
  parseOptimizerSettings,
  type OptimizerConnection,
  type OptimizerProviderOption,
  type OptimizerProviderId,
  type OptimizerSelection,
  type OptimizerSettingsSnapshot,
} from "./optimizer-model-state";

export {
  isOptimizerProviderId,
  isSafeOptimizerModelId,
  optimizerProviderLabel,
  optimizerProviderHasModelList,
  optimizerSelectionValue,
  parseOptimizerSelectionValue,
  parseOptimizerSettings,
} from "./optimizer-model-state";
export type {
  OptimizerConnection,
  OptimizerProviderOption,
  OptimizerProviderId,
  OptimizerSelection,
  OptimizerSettingsSnapshot,
} from "./optimizer-model-state";

interface OptimizerSettingsState {
  projectId: string | null;
  loading: boolean;
  error: string | null;
  data: OptimizerSettingsSnapshot | null;
}

interface OptimizerChangedEvent extends Event {
  detail?: { projectId?: string };
}

const SETTINGS_CHANGED_EVENT = "promptlab:optimizer-settings-changed";
const REQUEST_TIMEOUT_MS = 15_000;
const CHECK_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectOptimizerPath(projectId: string): string {
  return "/api/projects/" + encodeURIComponent(projectId) + "/optimizer";
}

async function responsePayload(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function payloadMessage(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  if (typeof value.message === "string") return value.message;
  if (typeof value.error === "string") return value.error;
  return fallback;
}

function announceOptimizerSettingsChanged(projectId: string) {
  window.dispatchEvent(
    new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: { projectId } }),
  );
}

export async function saveOptimizerSelection(
  projectId: string,
  selection: OptimizerSelection,
): Promise<void> {
  const response = await fetch(projectOptimizerPath(projectId), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(selection),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload = await responsePayload(response);
  if (!response.ok) {
    throw new Error(
      payloadMessage(payload, "Pilihan model optimasi tidak dapat disimpan."),
    );
  }
  announceOptimizerSettingsChanged(projectId);
}

export async function checkOptimizerConnection(
  projectId: string,
  selection: OptimizerSelection,
): Promise<{ message: string; checkedAt: string | null }> {
  const response = await fetch(projectOptimizerPath(projectId) + "/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(selection),
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  const payload = await responsePayload(response);
  if (!response.ok || !isRecord(payload) || payload.ok !== true) {
    throw new Error(
      payloadMessage(payload, "Koneksi model belum berhasil diperiksa."),
    );
  }
  announceOptimizerSettingsChanged(projectId);
  return {
    message:
      typeof payload.message === "string"
        ? payload.message
        : "Koneksi model berhasil diperiksa.",
    checkedAt: typeof payload.checkedAt === "string" ? payload.checkedAt : null,
  };
}

export function useOptimizerSettings(projectId: string | null) {
  const [state, setState] = useState<OptimizerSettingsState>({
    projectId: null,
    loading: false,
    error: null,
    data: null,
  });
  const requestVersion = useRef(0);
  const refresh = useCallback(async () => {
    if (!projectId) return null;
    const version = ++requestVersion.current;
    try {
      const response = await fetch(projectOptimizerPath(projectId), {
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const payload = await responsePayload(response);
      if (!response.ok) {
        throw new Error(
          payloadMessage(payload, "Pengaturan model optimasi tidak tersedia."),
        );
      }
      const data = parseOptimizerSettings(payload);
      if (version === requestVersion.current) {
        setState({ projectId, loading: false, error: null, data });
      }
      return data;
    } catch (cause) {
      const error =
        cause instanceof Error
          ? cause.message
          : "Pengaturan model optimasi tidak tersedia.";
      if (version === requestVersion.current) {
        setState((current) => ({
          projectId,
          loading: false,
          error,
          data: current.projectId === projectId ? current.data : null,
        }));
      }
      return null;
    }
  }, [projectId]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    return () => {
      active = false;
      requestVersion.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    function onSettingsChanged(event: OptimizerChangedEvent) {
      if (event.detail?.projectId === projectId) void refresh();
    }
    window.addEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
    return () =>
      window.removeEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
  }, [projectId, refresh]);

  const currentState =
    state.projectId === projectId
      ? state
      : { projectId, loading: Boolean(projectId), error: null, data: null };
  return { ...currentState, refresh };
}

function modelsForProvider(provider: OptimizerProviderOption): string[] {
  const models = new Set(provider.models);
  if (provider.defaultModel) models.add(provider.defaultModel);
  return [...models];
}

function matchingConnection(
  snapshot: OptimizerSettingsSnapshot | null,
  selection: OptimizerSelection,
): OptimizerConnection | null {
  const connection = snapshot?.connection;
  return connection?.provider === selection.provider &&
    connection.requestedModel === selection.model
    ? connection
    : null;
}

function connectionLabel(connection: OptimizerConnection | null): string {
  return connection?.connectionStatus === "verified"
    ? "Sudah diperiksa"
    : "Belum diperiksa";
}

export function OptimizerModelSettings() {
  const { activeProjectId } = useProjectScope();
  const { data, error, loading, refresh } =
    useOptimizerSettings(activeProjectId);
  const [draftState, setDraftState] = useState<{
    projectId: string | null;
    selectionKey: string;
    value: OptimizerSelection;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [actionMessage, setActionMessage] = useState<{
    text: string;
    failed: boolean;
  } | null>(null);

  const selectionKey = data ? optimizerSelectionValue(data.selection) : "";
  const defaultDraft = useMemo(() => {
    if (!data) return { provider: "campus_gateway" as const, model: "" };
    const selectedProvider = data.providers.find(
      (provider) => provider.provider === data.selection.provider,
    );
    return {
      provider: data.selection.provider,
      model:
        data.selection.model ||
        selectedProvider?.defaultModel ||
        (selectedProvider ? modelsForProvider(selectedProvider)[0] : "") ||
        "",
    };
  }, [data]);
  const draft =
    draftState?.projectId === activeProjectId &&
    draftState.selectionKey === selectionKey
      ? draftState.value
      : defaultDraft;
  function setDraft(
    next:
      | OptimizerSelection
      | ((current: OptimizerSelection) => OptimizerSelection),
  ) {
    setDraftState((current) => {
      const currentValue =
        current?.projectId === activeProjectId &&
        current.selectionKey === selectionKey
          ? current.value
          : defaultDraft;
      return {
        projectId: activeProjectId,
        selectionKey,
        value: typeof next === "function" ? next(currentValue) : next,
      };
    });
  }

  const selectedProvider = data?.providers.find(
    (provider) => provider.provider === draft.provider,
  );
  const providerModels = selectedProvider
    ? modelsForProvider(selectedProvider)
    : [];
  const savedSelection = data?.selection;
  const selectionIsSaved =
    savedSelection?.provider === draft.provider &&
    savedSelection.model === draft.model;
  const savedConnection = matchingConnection(data, draft);
  const modelListConfigured = selectedProvider
    ? optimizerProviderHasModelList(selectedProvider)
    : false;
  const manualModelAllowed = Boolean(selectedProvider) && !modelListConfigured;
  const modelIsValid = isSafeOptimizerModelId(draft.model.trim());
  const modelIsAllowed =
    !modelListConfigured || providerModels.includes(draft.model);
  const canSave =
    Boolean(activeProjectId) &&
    selectedProvider?.configured === true &&
    modelIsValid &&
    modelIsAllowed &&
    !saving;

  async function saveSelection() {
    if (
      !activeProjectId ||
      !selectedProvider?.configured ||
      !modelIsValid ||
      !modelIsAllowed
    )
      return;
    setSaving(true);
    setActionMessage(null);
    try {
      await saveOptimizerSelection(activeProjectId, {
        provider: draft.provider,
        model: draft.model.trim(),
      });
      setActionMessage({
        text: "Pilihan model tersimpan untuk optimasi berikutnya.",
        failed: false,
      });
    } catch (cause) {
      setActionMessage({
        text:
          cause instanceof Error
            ? cause.message
            : "Pilihan model optimasi tidak dapat disimpan.",
        failed: true,
      });
    } finally {
      setSaving(false);
    }
  }

  async function checkConnection() {
    if (
      !activeProjectId ||
      !selectedProvider?.configured ||
      !modelIsValid ||
      !modelIsAllowed ||
      !selectionIsSaved
    )
      return;
    setChecking(true);
    setActionMessage(null);
    try {
      const result = await checkOptimizerConnection(activeProjectId, {
        provider: draft.provider,
        model: draft.model.trim(),
      });
      setActionMessage({ text: result.message, failed: false });
    } catch (cause) {
      setActionMessage({
        text:
          cause instanceof Error
            ? cause.message
            : "Koneksi model belum berhasil diperiksa.",
        failed: true,
      });
    } finally {
      setChecking(false);
    }
  }

  return (
    <Card className={styles.settingsCard}>
      <CardHeader className={styles.settingsHeader}>
        <div>
          <CardTitle>Model untuk optimasi</CardTitle>
          <CardDescription>
            Pilihan ini berlaku untuk permintaan optimasi yang baru.
          </CardDescription>
        </div>
        {savedConnection?.connectionStatus === "verified" ? (
          <Badge variant="success">Sudah diperiksa</Badge>
        ) : (
          <Badge variant={selectedProvider?.configured ? "warning" : "muted"}>
            {selectedProvider?.configured
              ? connectionLabel(savedConnection)
              : "Belum diatur di server"}
          </Badge>
        )}
      </CardHeader>
      <CardContent className={styles.settingsBody}>
        {!activeProjectId ? (
          <p className={styles.inlineNote} role="status">
            Pilih atau buat proyek untuk mengatur model optimasi.
          </p>
        ) : loading && !data ? (
          <p className={styles.inlineNote} role="status">
            Memuat pilihan model…
          </p>
        ) : error && !data ? (
          <div className={styles.inlineError} role="alert">
            <span>{error}</span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void refresh()}
            >
              Coba lagi
            </Button>
          </div>
        ) : data ? (
          <>
            <div className={styles.selectedModel}>
              <span className={styles.selectedEyebrow}>Pilihan tersimpan</span>
              <span className={styles.selectedValue}>
                {optimizerProviderLabel(data.selection.provider)}{" "}
                <span aria-hidden="true">/</span>{" "}
                <code>
                  {data.selection.provider === "vllm_local" &&
                  data.selection.model
                    ? "Model server"
                    : data.selection.model || "Model belum dipilih"}
                </code>
              </span>
            </div>
            <div className={styles.settingsFields}>
              <div className="field">
                <label htmlFor="optimizer-provider">Penyedia model</label>
                <select
                  id="optimizer-provider"
                  className="input"
                  value={draft.provider}
                  onChange={(event) => {
                    const provider = event.target.value;
                    if (!isOptimizerProviderId(provider)) return;
                    const option = data.providers.find(
                      (candidate) => candidate.provider === provider,
                    );
                    setDraft({
                      provider,
                      model:
                        option?.defaultModel ??
                        (option ? modelsForProvider(option)[0] : "") ??
                        "",
                    });
                    setActionMessage(null);
                  }}
                  disabled={saving || checking}
                >
                  {data.providers.map((provider) => (
                    <option
                      key={provider.provider}
                      value={provider.provider}
                      disabled={!provider.configured}
                    >
                      {provider.label}
                      {!provider.configured ? " · Belum diatur di server" : ""}
                    </option>
                  ))}
                  {!data.providers.some(
                    (provider) => provider.provider === draft.provider,
                  ) ? (
                    <option value={draft.provider} disabled>
                      {optimizerProviderLabel(draft.provider)} · Belum tersedia
                    </option>
                  ) : null}
                </select>
              </div>
              <div className="field">
                <label htmlFor="optimizer-model">Model</label>
                <select
                  id="optimizer-model"
                  className="input"
                  value={draft.model}
                  onChange={(event) => {
                    setDraft((current) => ({
                      ...current,
                      model: event.target.value,
                    }));
                    setActionMessage(null);
                  }}
                  disabled={
                    saving ||
                    checking ||
                    !selectedProvider?.configured ||
                    providerModels.length === 0
                  }
                >
                  {providerModels.length ? (
                    providerModels.map((model, index) => (
                      <option key={model} value={model}>
                        {draft.provider === "vllm_local"
                          ? senopatiName(index, providerModels.length)
                          : model}
                      </option>
                    ))
                  ) : (
                    <option value="">Masukkan ID model di opsi lanjutan</option>
                  )}
                  {draft.model && !providerModels.includes(draft.model) ? (
                    <option value={draft.model}>
                      {draft.model} · ID khusus
                    </option>
                  ) : null}
                </select>
              </div>
            </div>
            <details className={styles.advancedModel}>
              <summary>Opsi lanjutan</summary>
              {manualModelAllowed ? (
                <div className="field">
                  <label htmlFor="optimizer-model-id">ID model khusus</label>
                  <input
                    id="optimizer-model-id"
                    className="input"
                    value={draft.model}
                    maxLength={200}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Contoh: model-name-v1"
                    onChange={(event) => {
                      setDraft((current) => ({
                        ...current,
                        model: event.target.value,
                      }));
                      setActionMessage(null);
                    }}
                    disabled={
                      saving || checking || !selectedProvider?.configured
                    }
                  />
                  <small>
                    Gunakan ID model dari penyedia. Kunci API tetap berada di
                    server.
                  </small>
                </div>
              ) : (
                <p className={styles.inlineNote}>
                  Daftar model dibatasi oleh konfigurasi server.
                </p>
              )}
            </details>
            <div className={styles.settingsActions}>
              <div className={styles.actionCopy}>
                {selectedProvider?.configured ? (
                  <span>
                    {savedConnection?.checkedAt
                      ? "Terakhir diperiksa " +
                        new Date(savedConnection.checkedAt).toLocaleString(
                          "id-ID",
                        )
                      : "Kunci model dikelola di konfigurasi server lokal."}
                  </span>
                ) : (
                  <span>Belum diatur di server.</span>
                )}
              </div>
              <div className={styles.actionButtons}>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void checkConnection()}
                  disabled={
                    !activeProjectId ||
                    !selectedProvider?.configured ||
                    !modelIsValid ||
                    !modelIsAllowed ||
                    !selectionIsSaved ||
                    checking ||
                    saving
                  }
                >
                  {checking ? "Memeriksa…" : "Cek koneksi"}
                </Button>
                <Button
                  type="button"
                  onClick={() => void saveSelection()}
                  disabled={!canSave || selectionIsSaved}
                >
                  {saving ? "Menyimpan…" : "Simpan"}
                </Button>
              </div>
            </div>
            <p className={styles.usageNote}>
              Cek koneksi mengirim satu permintaan kecil dan dapat memakai kuota
              penyedia.
            </p>
            {selectedProvider?.configured && modelIsValid && !modelIsAllowed ? (
              <p className={styles.inlineNote} role="status">
                Model ini tidak termasuk dalam daftar yang diizinkan di server.
              </p>
            ) : null}
            {actionMessage ? (
              <p
                className={
                  actionMessage.failed ? styles.inlineError : styles.inlineNote
                }
                role={actionMessage.failed ? "alert" : "status"}
                aria-live="polite"
              >
                {actionMessage.text}
              </p>
            ) : null}
          </>
        ) : (
          <p className={styles.inlineNote} role="status">
            Pengaturan model optimasi belum tersedia. Buka{" "}
            <Link href="/settings">Pengaturan</Link> kembali untuk mencoba lagi.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function quickOptions(
  snapshot: OptimizerSettingsSnapshot,
): Map<OptimizerProviderId, OptimizerSelection[]> {
  const groups = new Map<OptimizerProviderId, OptimizerSelection[]>();
  for (const provider of snapshot.providers) {
    if (!provider.configured) continue;
    const models = new Set(modelsForProvider(provider));
    if (
      snapshot.selection.provider === provider.provider &&
      snapshot.selection.model
    )
      models.add(snapshot.selection.model);
    if (!models.size) continue;
    groups.set(
      provider.provider,
      [...models].map((model) => ({ provider: provider.provider, model })),
    );
  }
  return groups;
}

export function OptimizerModelQuickPicker() {
  const { activeProjectId } = useProjectScope();
  const { data, loading } = useOptimizerSettings(activeProjectId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groups = useMemo(
    () =>
      data
        ? quickOptions(data)
        : new Map<OptimizerProviderId, OptimizerSelection[]>(),
    [data],
  );
  const selection = data?.selection;
  const selectedKey =
    selection?.model && selection.provider
      ? optimizerSelectionValue(selection)
      : "";
  const canChoose = Boolean(
    activeProjectId && data && groups.size > 0 && !saving,
  );

  async function choose(value: string) {
    if (!activeProjectId) return;
    const next = parseOptimizerSelectionValue(value);
    if (
      !next ||
      (next.provider === selection?.provider && next.model === selection.model)
    )
      return;
    setSaving(true);
    setError(null);
    try {
      await saveOptimizerSelection(activeProjectId, next);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Model optimasi tidak dapat diganti.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.quickPicker}>
      <label className="sr-only" htmlFor="workspace-optimizer-model">
        Model untuk optimasi
      </label>
      <div className={styles.quickSelect}>
        <select
          id="workspace-optimizer-model"
          value={selectedKey}
          onChange={(event) => void choose(event.target.value)}
          disabled={!canChoose}
          aria-busy={loading || saving}
          aria-label="Model untuk optimasi"
        >
          {!data ? (
            <option value="">
              {loading ? "Memuat model…" : "Model optimasi"}
            </option>
          ) : !selection?.model ? (
            <option value="">Pilih model optimasi</option>
          ) : null}
          {[...groups.entries()].map(([provider, options]) => (
            <optgroup key={provider} label={optimizerProviderLabel(provider)}>
              {options.map((option, index) => (
                <option
                  key={optimizerSelectionValue(option)}
                  value={optimizerSelectionValue(option)}
                >
                  {provider === "vllm_local"
                    ? "Optimasi / " + senopatiName(index, options.length)
                    : option.model}
                </option>
              ))}
            </optgroup>
          ))}
          {data && groups.size === 0 ? (
            <option value="">Model belum diatur di server</option>
          ) : null}
        </select>
        <ChevronDown size={17} aria-hidden />
      </div>
      {error ? (
        <span className={styles.quickError} role="alert" title={error}>
          Gagal menyimpan pilihan model
        </span>
      ) : null}
    </div>
  );
}

function senopatiName(index: number, count: number) {
  return count === 1 ? "Senopati" : "Senopati " + (index + 1);
}
