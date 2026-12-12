export interface WidthBounds {
  min: number;
  max: number;
}

/** Sisi panel tempat pegangan berada: kanan untuk sidebar kiri, kiri untuk panel kanan. */
export type HandleEdge = "left" | "right";

export const KEYBOARD_RESIZE_STEP = 16;

export function clampWidth(value: number, bounds: WidthBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
}

/** Nilai tersimpan yang kosong atau rusak kembali ke lebar bawaan. */
export function readStoredWidth(
  raw: string | null,
  fallback: number,
  bounds: WidthBounds,
): number {
  if (raw === null) return clampWidth(fallback, bounds);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return clampWidth(fallback, bounds);
  return clampWidth(parsed, bounds);
}

function growDirection(edge: HandleEdge): 1 | -1 {
  // Pegangan di kanan melebar saat ditarik ke kanan, pegangan di kiri saat ditarik ke kiri.
  return edge === "right" ? 1 : -1;
}

export function widthFromDrag(
  startWidth: number,
  startX: number,
  currentX: number,
  edge: HandleEdge,
  bounds: WidthBounds,
): number {
  return clampWidth(
    startWidth + (currentX - startX) * growDirection(edge),
    bounds,
  );
}

/** Lebar baru untuk tombol keyboard pada pegangan, atau null bila tombol tidak dipakai. */
export function widthFromKey(
  width: number,
  key: string,
  edge: HandleEdge,
  bounds: WidthBounds,
  step = KEYBOARD_RESIZE_STEP,
): number | null {
  switch (key) {
    case "ArrowRight":
      return clampWidth(width + step * growDirection(edge), bounds);
    case "ArrowLeft":
      return clampWidth(width - step * growDirection(edge), bounds);
    case "Home":
      return bounds.min;
    case "End":
      return bounds.max;
    default:
      return null;
  }
}
