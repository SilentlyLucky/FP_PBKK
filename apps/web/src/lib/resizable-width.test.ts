import { describe, expect, it } from "vitest";

import {
  clampWidth,
  readStoredWidth,
  widthFromDrag,
  widthFromKey,
} from "./resizable-width";

const bounds = { min: 200, max: 400 };

describe("resizable width", () => {
  it("keeps widths inside the bounds and rounds them", () => {
    expect(clampWidth(120, bounds)).toBe(200);
    expect(clampWidth(999, bounds)).toBe(400);
    expect(clampWidth(260.6, bounds)).toBe(261);
  });

  it("falls back to the default for missing or broken stored values", () => {
    expect(readStoredWidth(null, 260, bounds)).toBe(260);
    expect(readStoredWidth("abc", 260, bounds)).toBe(260);
    expect(readStoredWidth("320", 260, bounds)).toBe(320);
    expect(readStoredWidth("5000", 260, bounds)).toBe(400);
  });

  it("grows a left sidebar when its right-edge handle moves right", () => {
    expect(widthFromDrag(260, 100, 140, "right", bounds)).toBe(300);
    expect(widthFromDrag(260, 100, 60, "right", bounds)).toBe(220);
  });

  it("grows a right panel when its left-edge handle moves left", () => {
    expect(widthFromDrag(300, 500, 450, "left", bounds)).toBe(350);
    expect(widthFromDrag(300, 500, 560, "left", bounds)).toBe(240);
  });

  it("stops at the bounds while dragging", () => {
    expect(widthFromDrag(260, 0, 1000, "right", bounds)).toBe(400);
    expect(widthFromDrag(260, 0, -1000, "right", bounds)).toBe(200);
  });

  it("moves with the arrow keys in the same direction as dragging", () => {
    expect(widthFromKey(260, "ArrowRight", "right", bounds)).toBe(276);
    expect(widthFromKey(260, "ArrowLeft", "right", bounds)).toBe(244);
    expect(widthFromKey(260, "ArrowLeft", "left", bounds)).toBe(276);
    expect(widthFromKey(260, "ArrowRight", "left", bounds)).toBe(244);
  });

  it("jumps to the bounds with Home and End and ignores other keys", () => {
    expect(widthFromKey(260, "Home", "right", bounds)).toBe(200);
    expect(widthFromKey(260, "End", "right", bounds)).toBe(400);
    expect(widthFromKey(260, "Enter", "right", bounds)).toBeNull();
  });
});
