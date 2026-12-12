"use client";

import type {
  KeyboardEventHandler,
  MouseEventHandler,
  PointerEventHandler,
} from "react";

import type { HandleEdge } from "@/lib/resizable-width";

export interface ResizeHandleProps {
  label: string;
  controls: string;
  edge: HandleEdge;
  min: number;
  max: number;
  value: number;
  resizing?: boolean;
  className?: string | undefined;
  onPointerDown: PointerEventHandler<HTMLElement>;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  onDoubleClick: MouseEventHandler<HTMLElement>;
}

/** Garis tipis di tepi panel yang bisa ditarik, dipakai dengan useResizableWidth. */
export function ResizeHandle({
  label,
  controls,
  edge,
  min,
  max,
  value,
  resizing = false,
  className,
  onPointerDown,
  onKeyDown,
  onDoubleClick,
}: ResizeHandleProps) {
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      title="Tarik untuk mengubah lebar · klik dua kali untuk lebar bawaan"
      className={`resize-handle${className ? ` ${className}` : ""}`}
      data-edge={edge}
      data-resizing={resizing || undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
