"use client";

import { useEffect, useMemo, useState } from "react";
import { Lock } from "lucide-react";
import Link from "next/link";
import {
  fetchKnowledgeSourceSummariesByIds,
  KnowledgeSourcePageControls,
  type KnowledgeSourcePageState,
} from "@/components/knowledge-source-page";
import type {
  ControlledArm,
  ControlledArmId,
  ControlledEvaluationDraft,
  ControlledGraphSourceVersion,
  ControlledModelOption,
  ControlledPromptOption,
  ControlledPromptVersionOption,
  ControlledSourceOption,
} from "./controlled-evaluation-types";
import { Button } from "@/components/ui/button";
import { parseControlledCaseDraft } from "@/lib/controlled-evaluation-ui";
import styles from "./controlled-evaluation-components.module.css";

const requiredArms: readonly {
  id: ControlledArmId;
  label: string;
  description: string;
}[] = [
  {
    id: "original",
    label: "Original",
    description: "Prompt tanpa sumber knowledge",
  },
  { id: "rag", label: "RAG", description: "Retrieval leksikal" },
  {
    id: "graphrag",
    label: "GraphRAG",
    description: "Retrieval graph pada snapshot aktif",
  },
];

function sourceMatchesGraphSnapshot(
  source: ControlledSourceOption,
  graphSourcesById: ReadonlyMap<string, ControlledGraphSourceVersion>,
) {
  const graphSource = graphSourcesById.get(source.id);
  return (
    source.eligible &&
    !source.deleted &&
    source.permission === "campus_indexer_allowed" &&
    source.version !== null &&
    source.versionId !== null &&
    source.checksum !== null &&
    graphSource?.documentVersionId === source.versionId &&
    graphSource.checksum === source.checksum
  );
}

export function ControlledEvaluationSetup({
  projectId,
  targetProvider = "vllm_local",
  prompts,
  models,
  selectedModelId,
  onModelChange,
  reasoningEffort,
  onReasoningEffortChange,
  modelVerified,
  sources,
  graphSources,
  sourcePage,
  graphSnapshotId,
  sourceLoadError,
  starting,
  error,
  message,
  onStart,
}: {
  projectId: string | null;
  targetProvider?: import("@promptlab/contracts").TargetProviderId;
  prompts: ControlledPromptOption[];
  models: ControlledModelOption[];
  selectedModelId: string;
  onModelChange: (value: string) => void;
  reasoningEffort: string;
  onReasoningEffortChange: (value: string) => void;
  modelVerified: boolean;
  sources: ControlledSourceOption[];
  graphSources: ControlledGraphSourceVersion[];
  sourcePage: KnowledgeSourcePageState;
  graphSnapshotId: string | null;
  sourceLoadError: string | null;
  starting: boolean;
  error: string | null;
  message: string | null;
  onStart: (draft: ControlledEvaluationDraft) => void;
}) {
  const [promptId, setPromptId] = useState("");
  const [versions, setVersions] = useState<ControlledPromptVersionOption[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [baselineVersionId, setBaselineVersionId] = useState("");
  const [candidateVersionId, setCandidateVersionId] = useState("");
  const [datasetName, setDatasetName] = useState("");
  const [datasetVersion, setDatasetVersion] = useState("v1");
  const [casesText, setCasesText] = useState("");
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [selectedSourceDetails, setSelectedSourceDetails] = useState<
    Record<string, ControlledSourceOption>
  >({});
  const [sourceSelectionLoading, setSourceSelectionLoading] = useState(false);
  const [sourceSelectionError, setSourceSelectionError] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!projectId || !promptId) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => setVersionsLoading(true), 0);
    void fetch(
      "/api/projects/" + projectId + "/prompts/" + promptId + "/versions",
      {
        cache: "no-store",
        signal: controller.signal,
      },
    )
      .then(async (response) => {
        const payload = (await response.json()) as {
          versions?: ControlledPromptVersionOption[];
          error?: string;
          message?: string;
        };
        if (!response.ok) {
          throw new Error(
            payload.message ??
              payload.error ??
              "Riwayat prompt tidak dapat dimuat.",
          );
        }
        setVersions(payload.versions ?? []);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setVersionsError(
            cause instanceof Error
              ? cause.message
              : "Riwayat prompt tidak dapat dimuat.",
          );
        }
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (!controller.signal.aborted) setVersionsLoading(false);
      });

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, promptId]);

  const cases = useMemo(() => parseControlledCaseDraft(casesText), [casesText]);
  const baselinePrompt = versions.find(
    (version) => version.id === baselineVersionId,
  );
  const candidatePrompt = versions.find(
    (version) => version.id === candidateVersionId,
  );
  const selectedModel = models.find((model) => model.id === selectedModelId);
  const graphSourcesById = useMemo(
    () => new Map(graphSources.map((source) => [source.documentId, source])),
    [graphSources],
  );
  const commonSources = useMemo(() => {
    return sources.filter((source) =>
      sourceMatchesGraphSnapshot(source, graphSourcesById),
    );
  }, [graphSourcesById, sources]);
  const selectedSources = sourceIds.flatMap((id) =>
    selectedSourceDetails[id] ? [selectedSourceDetails[id]] : [],
  );
  const currentPageSourcesById = new Map(
    sources.map((source) => [source.id, source]),
  );
  const selectedSourceInvalid = sourceIds.some((id) => {
    const selectedSource = selectedSourceDetails[id];
    const currentSource = currentPageSourcesById.get(id);
    return (
      !selectedSource ||
      !sourceMatchesGraphSnapshot(selectedSource, graphSourcesById) ||
      Boolean(
        currentSource &&
        !sourceMatchesGraphSnapshot(currentSource, graphSourcesById),
      )
    );
  });

  useEffect(() => {
    if (!sourceIds.length) return;
    const commonSourcesById = new Map(
      commonSources.map((source) => [source.id, source]),
    );
    setSelectedSourceDetails((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of sourceIds) {
        const source = commonSourcesById.get(id);
        if (source && next[id] !== source) {
          next[id] = source;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [commonSources, sourceIds]);
  const newestVersion = Math.max(
    0,
    ...versions.map((version) => version.version),
  );
  const validEffort =
    !reasoningEffort ||
    (selectedModel?.supportedReasoningEfforts ?? []).includes(reasoningEffort);

  let formBlocker: string | null = null;
  if (!projectId) formBlocker = "Pilih proyek sebelum memulai evaluasi.";
  else if (!datasetName.trim() || !datasetVersion.trim()) {
    formBlocker = "Isi nama dan versi dataset.";
  } else if (!promptId) formBlocker = "Pilih prompt tersimpan.";
  else if (versionsLoading) formBlocker = "Menunggu riwayat versi prompt.";
  else if (!baselinePrompt || !candidatePrompt) {
    formBlocker = "Pilih versi baseline dan kandidat yang tersimpan.";
  } else if (baselinePrompt.id === candidatePrompt.id) {
    formBlocker =
      "Baseline dan kandidat harus memakai versi tersimpan yang berbeda.";
  } else if (baselinePrompt.text === candidatePrompt.text) {
    formBlocker =
      "Teks baseline dan kandidat identik; pilih versi dengan teks berbeda.";
  } else if (!selectedModel) formBlocker = "Senopati belum tersedia.";
  else if (!modelVerified) {
    formBlocker = "Verifikasi Senopati di Pengaturan.";
  } else if (!validEffort) {
    formBlocker = "Kedalaman berpikir tidak didukung model yang dipilih.";
  } else if (sourceLoadError || sourcePage.error) {
    formBlocker = sourceLoadError ?? sourcePage.error;
  } else if (sourcePage.loading || sourceSelectionLoading) {
    formBlocker = "Memuat sumber knowledge…";
  } else if (!graphSnapshotId) {
    formBlocker = "Aktifkan snapshot graph yang sesuai sebelum memulai A/R/G.";
  } else if (sourceIds.length === 0) {
    formBlocker =
      "Pilih sedikitnya satu sumber bersama untuk RAG dan GraphRAG.";
  } else if (selectedSourceInvalid) {
    formBlocker =
      "Pilihan sumber tidak lagi sama dengan sumber pada snapshot aktif. Muat ulang halaman lalu pilih kembali.";
  } else if (!cases.cases) formBlocker = cases.error;

  function toggleSource(source: ControlledSourceOption, checked: boolean) {
    const { id: sourceId } = source;
    setSourceSelectionError(null);
    setSourceIds((current) =>
      checked
        ? [...new Set([...current, sourceId])]
        : current.filter((id) => id !== sourceId),
    );
    setSelectedSourceDetails((current) => {
      if (checked) return { ...current, [sourceId]: source };
      const next = { ...current };
      delete next[sourceId];
      return next;
    });
  }

  function removeSelectedSource(sourceId: string) {
    setSourceIds((current) => current.filter((id) => id !== sourceId));
    setSelectedSourceDetails((current) => {
      const next = { ...current };
      delete next[sourceId];
      return next;
    });
    setSourceSelectionError(null);
  }

  function buildArm(
    arm: ControlledArmId,
    selectedSourcesForArm: ControlledSourceOption[],
  ): ControlledArm {
    const armSources =
      arm === "rag" || arm === "graphrag" ? selectedSourcesForArm : [];
    return {
      arm,
      provider: targetProvider,
      requestedModel: selectedModelId,
      reasoningEffort: reasoningEffort || null,
      retrieval: {
        strategy: arm === "graphrag" ? "graph" : "lexical",
        sourceIds: armSources.map((source) => source.id).sort(),
        snapshotId: arm === "graphrag" ? graphSnapshotId : null,
      },
      sources: armSources.map((source) => ({
        documentId: source.id,
        title: source.displayName,
        documentVersionId: source.versionId!,
        documentVersion: source.version!,
        checksum: source.checksum!,
      })),
    };
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !projectId ||
      formBlocker ||
      !baselinePrompt ||
      !candidatePrompt ||
      !cases.cases ||
      !promptId ||
      !selectedModel
    ) {
      return;
    }
    setSourceSelectionLoading(true);
    setSourceSelectionError(null);
    try {
      const { sources: latestSources, missingIds } =
        await fetchKnowledgeSourceSummariesByIds(projectId, sourceIds);
      const latestSourcesById = new Map(
        latestSources.map((source) => [source.id, source]),
      );
      const latestSelectedSources = sourceIds.flatMap((id) => {
        const source = latestSourcesById.get(id);
        return source ? [source] : [];
      });
      const invalidLatestSources = latestSelectedSources.filter(
        (source) => !sourceMatchesGraphSnapshot(source, graphSourcesById),
      );
      if (
        missingIds.length ||
        invalidLatestSources.length !== sourceIds.length
      ) {
        setSourceSelectionError(
          "Status sumber berubah atau tidak tersedia. Pilih ulang sumber yang masih tercakup pada snapshot aktif.",
        );
        return;
      }
      setSelectedSourceDetails(
        Object.fromEntries(
          latestSelectedSources.map((source) => [source.id, source]),
        ),
      );
      const orderedSources = [...latestSelectedSources].sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          right.id.localeCompare(left.id),
      );
      onStart({
        datasetName: datasetName.trim(),
        datasetVersion: datasetVersion.trim(),
        promptId,
        baselinePrompt,
        candidatePrompt,
        cases: cases.cases,
        arms: requiredArms.map(({ id }) => buildArm(id, orderedSources)),
        requestedModel: selectedModelId,
        reasoningEffort,
      });
    } catch (cause) {
      setSourceSelectionError(
        cause instanceof Error
          ? cause.message
          : "Status sumber tidak dapat diperiksa.",
      );
    } finally {
      setSourceSelectionLoading(false);
    }
  }

  return (
    <form className={styles.setup} onSubmit={submit}>
      <div className={styles.formGrid}>
        <div className={styles.step}>
          <div className="field">
            <label htmlFor="controlled-dataset-name">Nama dataset</label>
            <input
              id="controlled-dataset-name"
              className="input"
              maxLength={120}
              value={datasetName}
              onChange={(event) => setDatasetName(event.target.value)}
              required
              disabled={starting}
            />
          </div>
          <div className="field">
            <label htmlFor="controlled-dataset-version">Versi dataset</label>
            <input
              id="controlled-dataset-version"
              className="input"
              maxLength={80}
              value={datasetVersion}
              onChange={(event) => setDatasetVersion(event.target.value)}
              required
              disabled={starting}
            />
          </div>
        </div>
        <div className={styles.step}>
          <div className="field">
            <label htmlFor="controlled-prompt">Prompt yang diuji</label>
            <select
              id="controlled-prompt"
              className="select"
              value={promptId}
              onChange={(event) => {
                setPromptId(event.target.value);
                setVersions([]);
                setBaselineVersionId("");
                setCandidateVersionId("");
                setVersionsLoading(false);
                setVersionsError(null);
              }}
              disabled={!prompts.length || starting}
              required
            >
              <option value="">Pilih prompt tersimpan</option>
              {prompts.map((prompt) => (
                <option key={prompt.id} value={prompt.id}>
                  {prompt.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="controlled-baseline-version">
              Versi baseline tersimpan
            </label>
            <select
              id="controlled-baseline-version"
              className="select"
              value={baselineVersionId}
              onChange={(event) => setBaselineVersionId(event.target.value)}
              disabled={!versions.length || starting}
              required
            >
              <option value="">Pilih versi baseline</option>
              {versions.map((version) => (
                <option key={version.id} value={version.id}>
                  v{version.version} ·{" "}
                  {version.version === newestVersion ? "terbaru" : "riwayat"}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="controlled-candidate-version">
              Versi kandidat tersimpan
            </label>
            <select
              id="controlled-candidate-version"
              className="select"
              value={candidateVersionId}
              onChange={(event) => setCandidateVersionId(event.target.value)}
              disabled={!versions.length || starting}
              required
            >
              <option value="">Pilih versi kandidat</option>
              {versions.map((version) => (
                <option key={version.id} value={version.id}>
                  v{version.version} ·{" "}
                  {version.version === newestVersion ? "terbaru" : "riwayat"}
                </option>
              ))}
            </select>
            <p className="helper">
              Kedua versi harus berasal dari prompt yang sama dan teksnya harus
              berbeda. Pilihan ini dibekukan pada run.
            </p>
          </div>
        </div>
        <div className={styles.step}>
          <div className="field">
            <label htmlFor="controlled-model">Model</label>
            <select
              id="controlled-model"
              className="select"
              value={selectedModelId}
              onChange={(event) => onModelChange(event.target.value)}
              disabled={!models.length || starting}
              required
            >
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName}
                </option>
              ))}
              {!models.length ? (
                <option value="">Muat model dari Pengaturan</option>
              ) : null}
            </select>
            {!modelVerified ? (
              <p className="helper" role="status">
                Model ini perlu diverifikasi sebelum evaluasi dapat dimulai.{" "}
                <Link className="knowledge-link" href="/settings">
                  Buka Pengaturan
                </Link>
              </p>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor="controlled-reasoning-effort">
              Kedalaman berpikir
            </label>
            <select
              id="controlled-reasoning-effort"
              className="select"
              value={reasoningEffort}
              onChange={(event) => onReasoningEffortChange(event.target.value)}
              disabled={!selectedModel || starting}
            >
              <option value="">Bawaan model</option>
              {(selectedModel?.supportedReasoningEfforts ?? []).map(
                (effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ),
              )}
            </select>
          </div>
        </div>
      </div>

      {versionsLoading ? (
        <p className="helper" role="status">
          Memuat versi prompt…
        </p>
      ) : null}
      {versionsError ? (
        <p className="error-message" role="alert">
          {versionsError}
        </p>
      ) : null}

      <div className={styles.armSelection}>
        <p className={styles.armLegend}>Metode otomatis</p>
        <ul className={styles.armOptions} aria-label="Metode yang dibandingkan">
          {requiredArms.map((arm) => (
            <li key={arm.id}>
              <Lock aria-hidden="true" size={14} />
              <span>
                <strong>{arm.label}</strong>
                <small>
                  {arm.id === "graphrag" && !graphSnapshotId
                    ? "Wajib, menunggu snapshot graph aktif"
                    : arm.description}
                </small>
              </span>
            </li>
          ))}
        </ul>
        <p className="helper">
          Batch selalu mencakup Original, RAG, dan GraphRAG. Pilihan metode
          tidak diperlukan; model dan sumber dibuat sama agar hasilnya setara.
        </p>
      </div>

      <SourceSelection
        sources={sources}
        graphSources={graphSources}
        selectedIds={sourceIds}
        selectedSources={selectedSources}
        sourcePage={sourcePage}
        disabled={starting}
        validating={sourceSelectionLoading}
        sourceLoadError={sourceLoadError}
        sourceSelectionError={sourceSelectionError}
        graphSnapshotId={graphSnapshotId}
        onToggle={toggleSource}
        onRemoveSelected={removeSelectedSource}
      />

      <div className="field">
        <label htmlFor="controlled-cases">
          Kasus development dan holdout (JSON)
        </label>
        <textarea
          id="controlled-cases"
          className="input experiment-input"
          value={casesText}
          onChange={(event) => setCasesText(event.target.value)}
          placeholder="Tempel array JSON berisi 2–20 kasus dengan id, split, dan input."
          aria-describedby="controlled-case-help"
          required
          disabled={starting}
        />
        <p id="controlled-case-help" className="helper">
          Kasus harus memiliki ID unik dan sedikitnya satu split development
          serta satu holdout. Label dan verifikasi tetap menjadi bukti
          evaluator; worker tidak mengirimkannya ke model target.
        </p>
        {cases.cases ? (
          <p className="helper" role="status">
            {cases.cases.length} kasus ·{" "}
            {cases.cases.filter((item) => item.split === "development").length}{" "}
            development ·{" "}
            {cases.cases.filter((item) => item.split === "holdout").length}{" "}
            holdout
          </p>
        ) : casesText.trim() ? (
          <p className="error-message" role="status">
            {cases.error}
          </p>
        ) : null}
        <p className="helper" role="status">
          {cases.cases
            ? `${cases.cases.length} kasus × 3 arm × baseline/kandidat = ${cases.cases.length * 6} panggilan target.`
            : "3 arm × baseline/kandidat = 6 panggilan target per kasus."}
        </p>
        <details className={styles.caseExample}>
          <summary>Contoh format kasus</summary>
          <pre>
            {JSON.stringify(
              [
                {
                  id: "dev-1",
                  split: "development",
                  input: "Pertanyaan contoh untuk development.",
                },
                {
                  id: "holdout-1",
                  split: "holdout",
                  input: "Pertanyaan contoh untuk holdout.",
                },
              ],
              null,
              2,
            )}
          </pre>
        </details>
      </div>

      {formBlocker ? (
        <p className={`helper ${styles.blocker}`} role="status">
          {formBlocker}
        </p>
      ) : null}
      {error ? (
        <p className="error-message" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="success-message" role="status">
          {message}
        </p>
      ) : null}
      <div className={styles.submitRow}>
        <Button type="submit" disabled={starting || Boolean(formBlocker)}>
          {starting ? "Menyiapkan evaluasi…" : "Mulai evaluasi terkontrol"}
        </Button>
        <span className="helper">
          Setiap pasangan baseline dan kandidat memakai kasus serta konteks yang
          sama.
        </span>
      </div>
    </form>
  );
}

function SourceSelection({
  sources,
  graphSources,
  selectedIds,
  selectedSources,
  sourcePage,
  disabled,
  validating,
  sourceLoadError,
  sourceSelectionError,
  graphSnapshotId,
  onToggle,
  onRemoveSelected,
}: {
  sources: ControlledSourceOption[];
  graphSources: ControlledGraphSourceVersion[];
  selectedIds: string[];
  selectedSources: ControlledSourceOption[];
  sourcePage: KnowledgeSourcePageState;
  disabled: boolean;
  validating: boolean;
  sourceLoadError: string | null;
  sourceSelectionError: string | null;
  graphSnapshotId?: string | null;
  onToggle: (source: ControlledSourceOption, checked: boolean) => void;
  onRemoveSelected: (id: string) => void;
}) {
  const graphSourcesById = useMemo(
    () => new Map(graphSources.map((source) => [source.documentId, source])),
    [graphSources],
  );

  return (
    <fieldset className={styles.sourceSelection}>
      <legend>Sumber bersama untuk RAG dan GraphRAG</legend>
      <div className={styles.sourceSelectionBody}>
        {sourceLoadError ? (
          <p className="error-message" role="alert">
            {sourceLoadError}
          </p>
        ) : null}
        {sourcePage.error ? (
          <p className="error-message" role="alert">
            {sourcePage.error}
          </p>
        ) : null}
        {sourceSelectionError ? (
          <p className="error-message" role="alert">
            {sourceSelectionError}
          </p>
        ) : null}
        <KnowledgeSourcePageControls
          state={sourcePage}
          idPrefix="controlled-evaluation-source"
          disabled={disabled || validating}
        />
        <p className="helper" role="status">
          {selectedIds.length} sumber dipilih dari seluruh halaman.
          {selectedSources.length !== selectedIds.length
            ? " Sebagian pilihan sedang diperiksa."
            : ""}
        </p>
        {selectedIds.length ? (
          <div>
            <p className="helper">Sumber yang dipilih</p>
            <div className={styles.sourceList}>
              {selectedIds.map((id) => {
                const source = selectedSources.find(
                  (candidate) => candidate.id === id,
                );
                return (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked
                      disabled={disabled || validating}
                      aria-label={`Hapus pilihan ${source?.displayName ?? id}`}
                      onChange={() => onRemoveSelected(id)}
                    />
                    <span>
                      <strong>
                        {source?.displayName ?? "Sumber tersimpan"}
                      </strong>
                      <small>
                        {source
                          ? `v${source.version ?? "tidak tersedia"} · checksum ${source.checksum?.slice(0, 12) ?? "tidak tersedia"}`
                          : `ID ${id} · metadata belum tersedia`}
                      </small>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}
        {sources.length ? (
          <div className={styles.sourceList}>
            {sources.map((source) => {
              const selectable = sourceMatchesGraphSnapshot(
                source,
                graphSourcesById,
              );
              const unavailableReason =
                !source.eligible || source.deleted
                  ? `Belum siap (${source.extractStatus})`
                  : source.permission !== "campus_indexer_allowed"
                    ? "Local-only; izin provider belum diberikan"
                    : !graphSnapshotId
                      ? "Snapshot graph aktif tidak tersedia"
                      : "Versi ini tidak tercakup pada snapshot graph aktif";
              return (
                <label key={source.id}>
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(source.id)}
                    disabled={
                      disabled ||
                      validating ||
                      (!selectable && !selectedIds.includes(source.id))
                    }
                    onChange={(event) => onToggle(source, event.target.checked)}
                  />
                  <span>
                    <strong>{source.displayName}</strong>
                    <small>
                      {selectable
                        ? `v${source.version} · checksum ${source.checksum?.slice(0, 12)} · versi ini dipakai oleh kedua metode`
                        : unavailableReason}
                    </small>
                  </span>
                </label>
              );
            })}
          </div>
        ) : sourcePage.loading ? (
          <p className="helper" role="status">
            Memuat halaman sumber…
          </p>
        ) : sourcePage.total === 0 ? (
          <p className="helper">
            {sourcePage.search.trim()
              ? "Tidak ada sumber yang cocok dengan pencarian ini."
              : sourcePage.projectTotal === 0
                ? "Belum ada sumber knowledge di proyek ini."
                : "Tidak ada hasil pada halaman ini."}
          </p>
        ) : (
          <p className="helper">
            Tidak ada hasil pada halaman ini. Cari sumber atau buka halaman
            berikutnya.
          </p>
        )}
        <p className="helper">
          Pilihan versi dan checksum yang sama dibekukan untuk retrieval
          leksikal RAG dan retrieval graph pada snapshot aktif.
        </p>
      </div>
    </fieldset>
  );
}
