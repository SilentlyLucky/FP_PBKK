"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  clampWidth,
  readStoredWidth,
  widthFromDrag,
  widthFromKey,
  type HandleEdge,
} from "@/lib/resizable-width";

export interface ResizableWidthOptions {
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
  edge: HandleEdge;
}

function storeWidth(key: string, width: number) {
  try {
    window.localStorage.setItem(key, String(width));
  } catch {
    // Penyimpanan diblokir: lebar hanya berlaku untuk sesi ini.
  }
}

export function useResizableWidth({
  storageKey,
  defaultWidth,
  min,
  max,
  edge,
}: ResizableWidthOptions) {
  const bounds = useMemo(() => ({ min, max }), [min, max]);
  const [width, setWidth] = useState(() => clampWidth(defaultWidth, bounds));
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  const stopDragRef = useRef<(() => void) | null>(null);

  const applyWidth = useCallback((next: number) => {
    widthRef.current = next;
    setWidth(next);
  }, []);

  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(storageKey);
    } catch {
      // Penyimpanan diblokir: pakai lebar bawaan.
    }
    // Lebar tersimpan hanya diketahui di browser; dibaca setelah hidrasi.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    applyWidth(readStoredWidth(stored, defaultWidth, bounds));
  }, [applyWidth, bounds, defaultWidth, storageKey]);

  // Lepas listener bila komponen hilang di tengah drag.
  useEffect(() => () => stopDragRef.current?.(), []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = widthRef.current;

      function onMove(moveEvent: PointerEvent) {
        applyWidth(
          widthFromDrag(startWidth, startX, moveEvent.clientX, edge, bounds),
        );
      }

      function stop() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        document.body.classList.remove("is-resizing");
        stopDragRef.current = null;
        setResizing(false);
        storeWidth(storageKey, widthRef.current);
      }

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
      document.body.classList.add("is-resizing");
      stopDragRef.current = stop;
      setResizing(true);
    },
    [applyWidth, bounds, edge, storageKey],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const next = widthFromKey(widthRef.current, event.key, edge, bounds);
      if (next === null) return;
      event.preventDefault();
      applyWidth(next);
      storeWidth(storageKey, next);
    },
    [applyWidth, bounds, edge, storageKey],
  );

  const onDoubleClick = useCallback(() => {
    const next = clampWidth(defaultWidth, bounds);
    applyWidth(next);
    storeWidth(storageKey, next);
  }, [applyWidth, bounds, defaultWidth, storageKey]);

  return {
    width,
    resizing,
    handleProps: {
      edge,
      min,
      max,
      value: width,
      resizing,
      onPointerDown,
      onKeyDown,
      onDoubleClick,
    },
  };
}
