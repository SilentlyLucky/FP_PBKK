"use client";

import { useCallback, useEffect, useState } from "react";

import { IdSchema } from "@promptlab/contracts";

import { Button } from "@/components/ui/button";

export interface KnowledgeSourceSummary {
  id: string;
  displayName: string;
  sourceKind: string;
  permission: "local_only" | "campus_indexer_allowed";
  updatedAt: string;
  deleted: boolean;
  version: number | null;
  versionId: string | null;
  checksum: string | null;
  eligible: boolean;
  contentType: string | null;
  wordCount: number | null;
  extractStatus: string;
  chunkCount: number;
  sourceRef?: string | null;
  semanticReadiness?: {
    status: string;
    profiles?: Array<{
      requestedModel: string;
      observedModel: string;
      chunkCount: number;
      embeddedChunkCount: number;
      status: string;
    }>;
  } | null;
}

export interface KnowledgeSourcePagePayload {
  projectId: string;
  sources: KnowledgeSourceSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  projectTotal: number;
}

export interface KnowledgeSourcePageState {
  projectId: string | null;
  sources: KnowledgeSourceSummary[];
  search: string;
  setSearch: (value: string) => void;
  page: number;
  setPage: (value: number) => void;
  total: number;
  totalPages: number;
  projectTotal: number;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

const DEFAULT_PAGE_SIZE = 25;
const SELECTED_SOURCE_LOOKUP_BATCH_SIZE = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function responseMessage(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.message === "string") return value.message;
  if (typeof value.error === "string") return value.error;
  return null;
}

async function requestKnowledgeSourcePage(
  projectId: string,
  options:
    | { ids: readonly string[] }
    | { page: number; pageSize: number; search?: string },
  signal?: AbortSignal,
): Promise<KnowledgeSourcePagePayload> {
  const query = new URLSearchParams();
  if ("ids" in options) {
    query.set("ids", options.ids.join(","));
  } else {
    query.set("page", String(options.page));
    query.set("pageSize", String(Math.min(50, Math.max(1, options.pageSize))));
    if (options.search) query.set("search", options.search);
  }
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/knowledge/sources?${query}`,
    { cache: "no-store", ...(signal ? { signal } : {}) },
  );
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      responseMessage(payload) ?? "Daftar sumber knowledge tidak dapat dimuat.",
    );
  }
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.sources) ||
    typeof payload.page !== "number" ||
    typeof payload.pageSize !== "number" ||
    typeof payload.total !== "number" ||
    typeof payload.totalPages !== "number" ||
    typeof payload.projectTotal !== "number"
  ) {
    throw new Error(
      "Daftar sumber knowledge memiliki format yang tidak valid.",
    );
  }
  return payload as unknown as KnowledgeSourcePagePayload;
}

export function useKnowledgeSourcePage(
  projectId: string | null,
): KnowledgeSourcePageState {
  const [filters, setFilters] = useState(() => ({
    projectId,
    search: "",
    debouncedSearch: "",
    page: 1,
  }));
  if (filters.projectId !== projectId) {
    setFilters({ projectId, search: "", debouncedSearch: "", page: 1 });
  }
  const currentFilters =
    filters.projectId === projectId
      ? filters
      : { projectId, search: "", debouncedSearch: "", page: 1 };
  const { search, debouncedSearch, page } = currentFilters;
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    payload: KnowledgeSourcePagePayload;
  } | null>(null);
  const [errorSnapshot, setErrorSnapshot] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const pageSize = DEFAULT_PAGE_SIZE;
  const key = JSON.stringify([
    projectId,
    page,
    debouncedSearch,
    pageSize,
    revision,
  ]);
  const currentSnapshot = snapshot?.key === key ? snapshot.payload : null;
  const error = errorSnapshot?.key === key ? errorSnapshot.message : null;

  useEffect(() => {
    const timeout = window.setTimeout(
      () =>
        setFilters((current) =>
          current.projectId === projectId
            ? { ...current, debouncedSearch: search.trim() }
            : current,
        ),
      250,
    );
    return () => window.clearTimeout(timeout);
  }, [projectId, search]);

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    void requestKnowledgeSourcePage(
      projectId,
      { page, pageSize, search: debouncedSearch },
      controller.signal,
    )
      .then((payload) => {
        if (controller.signal.aborted) return;
        setSnapshot({ key, payload });
        setErrorSnapshot(null);
        if (payload.page !== page) {
          setFilters((current) =>
            current.projectId === projectId
              ? { ...current, page: payload.page }
              : current,
          );
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setErrorSnapshot({
          key,
          message:
            cause instanceof Error
              ? cause.message
              : "Daftar sumber knowledge tidak dapat dimuat.",
        });
      });
    return () => controller.abort();
  }, [debouncedSearch, key, page, pageSize, projectId, revision]);

  const setSearch = useCallback(
    (value: string) => {
      setFilters((current) =>
        current.projectId === projectId
          ? { ...current, search: value, page: 1 }
          : { projectId, search: value, debouncedSearch: "", page: 1 },
      );
    },
    [projectId],
  );
  const setPage = useCallback(
    (value: number) => {
      const nextPage = Math.max(1, Math.trunc(value));
      setFilters((current) =>
        current.projectId === projectId
          ? { ...current, page: nextPage }
          : { projectId, search: "", debouncedSearch: "", page: nextPage },
      );
    },
    [projectId],
  );
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  return {
    projectId,
    sources: currentSnapshot?.sources ?? [],
    search,
    setSearch,
    page: currentSnapshot?.page ?? page,
    setPage,
    total: currentSnapshot?.total ?? 0,
    totalPages: currentSnapshot?.totalPages ?? 0,
    projectTotal: currentSnapshot?.projectTotal ?? 0,
    loading: Boolean(projectId) && !currentSnapshot && !error,
    error,
    refresh,
  };
}

export async function fetchKnowledgeSourceSummariesByIds(
  projectId: string,
  sourceIds: readonly string[],
  signal?: AbortSignal,
): Promise<{ sources: KnowledgeSourceSummary[]; missingIds: string[] }> {
  const requestedIds = [
    ...new Map(sourceIds.map((id) => [id.toLowerCase(), id])).values(),
  ];
  const unresolved = new Set(requestedIds);
  const validIds = requestedIds.filter((id) => IdSchema.safeParse(id).success);
  if (!validIds.length) {
    return { sources: [], missingIds: [...unresolved] };
  }

  const sourcesById = new Map<string, KnowledgeSourceSummary>();
  const requestedIdByNormalizedId = new Map(
    requestedIds.map((id) => [id.toLowerCase(), id]),
  );
  for (
    let offset = 0;
    offset < validIds.length && unresolved.size > 0;
    offset += SELECTED_SOURCE_LOOKUP_BATCH_SIZE
  ) {
    const result = await requestKnowledgeSourcePage(
      projectId,
      {
        ids: validIds.slice(offset, offset + SELECTED_SOURCE_LOOKUP_BATCH_SIZE),
      },
      signal,
    );
    for (const source of result.sources) {
      const requestedId = requestedIdByNormalizedId.get(
        source.id.toLowerCase(),
      );
      if (requestedId && unresolved.delete(requestedId)) {
        sourcesById.set(source.id, source);
      }
    }
  }

  return {
    sources: [...sourcesById.values()],
    missingIds: requestedIds.filter((id) => unresolved.has(id)),
  };
}

export function KnowledgeSourcePageControls({
  state,
  idPrefix,
  disabled = false,
}: {
  state: KnowledgeSourcePageState;
  idPrefix: string;
  disabled?: boolean;
}) {
  const displayedPage = state.page;
  const firstResult = state.total
    ? (displayedPage - 1) * DEFAULT_PAGE_SIZE + 1
    : 0;
  const lastResult = Math.min(displayedPage * DEFAULT_PAGE_SIZE, state.total);
  // Satu halaman atau kosong: kedua tombol pasti nonaktif, jadi tidak perlu ditampilkan.
  const showPageButtons = state.totalPages > 1 || displayedPage > 1;

  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-search`}>Cari sumber knowledge</label>
        <input
          id={`${idPrefix}-search`}
          className="input"
          type="search"
          value={state.search}
          onChange={(event) => state.setSearch(event.target.value)}
          placeholder="Nama, jenis, atau tipe sumber"
          disabled={disabled || !state.projectId}
        />
      </div>
      <div className="source-pager" aria-label="Halaman sumber knowledge">
        {showPageButtons ? (
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || state.loading || displayedPage <= 1}
            onClick={() => state.setPage(displayedPage - 1)}
          >
            Sebelumnya
          </Button>
        ) : null}
        <span className="helper" role="status">
          {state.loading
            ? "Memuat halaman sumber…"
            : state.error
              ? "Daftar sumber gagal dimuat."
              : `${firstResult}–${lastResult} dari ${state.total} hasil · ${state.projectTotal} sumber di proyek`}
        </span>
        {showPageButtons ? (
          <Button
            type="button"
            variant="secondary"
            disabled={
              disabled ||
              state.loading ||
              displayedPage >= state.totalPages ||
              state.totalPages === 0
            }
            onClick={() => state.setPage(displayedPage + 1)}
          >
            Berikutnya
          </Button>
        ) : null}
      </div>
      {state.error ? (
        <div className="form-row" role="alert">
          <span>{state.error}</span>
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || state.loading}
            onClick={state.refresh}
          >
            Coba lagi
          </Button>
        </div>
      ) : null}
    </>
  );
}
