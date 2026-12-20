"use client";

// Status perencana Senopati per proyek. Perencana (pencarian sumber dan tanya
// balik) selalu memakai Senopati, jadi tidak ada lagi pilihan model optimasi.
import { useCallback, useEffect, useRef, useState } from "react";

import {
  parseOptimizerSettings,
  type OptimizerSettingsSnapshot,
} from "./optimizer-model-state";

export type {
  OptimizerConnection,
  OptimizerSelection,
  OptimizerSettingsSnapshot,
} from "./optimizer-model-state";

interface OptimizerSettingsState {
  projectId: string | null;
  loading: boolean;
  error: string | null;
  data: OptimizerSettingsSnapshot | null;
}

const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectOptimizerPath(projectId: string): string {
  return "/api/projects/" + encodeURIComponent(projectId) + "/optimizer";
}

function payloadMessage(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  if (typeof value.message === "string") return value.message;
  if (typeof value.error === "string") return value.error;
  return fallback;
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
      const payload: unknown = await response.json().catch(() => null);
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

  const currentState =
    state.projectId === projectId
      ? state
      : { projectId, loading: Boolean(projectId), error: null, data: null };
  return { ...currentState, refresh };
}
