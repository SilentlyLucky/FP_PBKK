"use client";
import { useSyncExternalStore, useState } from "react";
function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener("promptlab-mode", refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener("promptlab-mode", refresh);
  };
}
export function useAnswerMode(projectId: string | null) {
  const key = "promptlab.senopati.mode." + projectId;
  const mode = useSyncExternalStore(
    subscribe,
    () => {
      try {
        const value = localStorage.getItem(key);
        return value === "none" || value === "thinking" ? value : "auto";
      } catch {
        return "auto";
      }
    },
    () => "auto",
  );
  return {
    mode,
    save: (value: string) => {
      localStorage.setItem(key, value);
      window.dispatchEvent(new Event("promptlab-mode"));
    },
  };
}
export function AnswerMode({
  projectId,
  disabled = false,
}: {
  projectId: string | null;
  disabled?: boolean;
}) {
  const { mode, save } = useAnswerMode(projectId);
  const [error, setError] = useState(false);
  return (
    <>
      <select
        className="answer-mode"
        aria-label="Cara menjawab"
        disabled={!projectId || disabled}
        value={mode}
        onChange={(e) => {
          try {
            save(e.target.value);
            setError(false);
          } catch {
            setError(true);
          }
        }}
      >
        <option value="auto">Otomatis</option>
        <option value="none">Langsung</option>
        <option value="thinking">Thinking penuh</option>
      </select>
      {error && (
        <span role="alert">Peramban tidak dapat menyimpan pilihan.</span>
      )}
    </>
  );
}
