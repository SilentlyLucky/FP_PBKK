import { describe, expect, it } from "vitest";
import {
  PILOT_DOMAINS,
  REPORT_HEAD,
  accuracy,
  baselineOf,
  groupMatrix,
  oursOf,
  paretoFront,
  reportCsv,
  reportRows,
  scatterLayout,
} from "./pilot-results";

const math = PILOT_DOMAINS.find((d) => d.id === "math")!;
const code = PILOT_DOMAINS.find((d) => d.id === "code")!;

describe("pilot results", () => {
  it("keeps the published v4 accuracy figures", () => {
    expect(accuracy(oursOf(math), math)).toBeCloseTo(85.71, 2);
    expect(accuracy(baselineOf(math), math)).toBeCloseTo(81.32, 2);
    expect(accuracy(oursOf(code), code)).toBeCloseTo(58.29, 2);
    expect(accuracy(baselineOf(code), code)).toBeCloseTo(56.0, 2);
    expect(baselineOf(code).name).toBe("Senopati thinking 60K");
  });

  it("keeps group counts consistent with the totals", () => {
    for (const d of PILOT_DOMAINS) {
      const sizes = d.groups.reduce((sum, [, n]) => sum + n, 0);
      expect(sizes).toBe(d.attempts);
      for (const m of d.modes) {
        expect(m.groups.reduce((a, b) => a + b, 0)).toBe(m.correct);
        expect(m.ci[0]).toBeLessThan(accuracy(m, d));
        expect(m.ci[1]).toBeGreaterThan(accuracy(m, d));
      }
    }
  });

  it("builds the Pareto front from fastest to most accurate", () => {
    expect(paretoFront(math.modes, 0).map((m) => m.id)).toEqual([
      "direct",
      "v3",
      "v4",
    ]);
    // Pada P90 waktu dan akurasi naik bersama, jadi tidak ada yang kalah.
    expect(paretoFront(math.modes, 1)).toHaveLength(5);
    expect(paretoFront(code.modes, 0).map((m) => m.id)).toEqual([
      "direct",
      "think32",
      "think60",
      "v4",
    ]);
  });

  it("places scatter labels inside the plot without overlapping", () => {
    for (const width of [340, 600, 1000])
      for (const d of PILOT_DOMAINS)
        for (const tail of [0, 1] as const) {
          const layout = scatterLayout(d, tail, width);
          const boxes = layout.points.map((p) => p.label);
          for (const b of boxes) {
            expect(b.x1).toBeGreaterThanOrEqual(layout.plot.left);
            expect(b.x2).toBeLessThanOrEqual(layout.plot.right);
          }
          for (let i = 0; i < boxes.length; i++)
            for (let j = i + 1; j < boxes.length; j++) {
              const a = boxes[i]!;
              const b = boxes[j]!;
              const area =
                Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) *
                Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
              expect(area).toBe(0);
            }
          expect(layout.narrow).toBe(width < 560);
        }
  });

  it("exports a BOM CSV with one row per mode", () => {
    const rows = reportRows();
    expect(rows).toHaveLength(9);
    const csv = reportCsv();
    expect(csv.startsWith("\ufeff" + REPORT_HEAD.join(","))).toBe(true);
    expect(csv).toContain("Matematika,Agen v4,234,273,85.71,78,92.3");
    expect(reportCsv([["a,b", 1]])).toContain('"a,b",1');
  });

  it("marks the best method per group in the heatmap", () => {
    const { columns, rows, heat } = groupMatrix(code);
    expect(columns.map((m) => m.id)).toEqual(["direct", "think60", "v4"]);
    expect(rows[2]!.cells.map((c) => c.best)).toEqual([false, false, true]);
    // Mudah: thinking 60K dan agen v4 seri di 40 dari 43.
    expect(rows[0]!.cells.filter((c) => c.best)).toHaveLength(2);
    const shares = rows.flatMap((r) => r.cells.map((c) => heat(c.share)));
    expect(Math.min(...shares)).toBe(8);
    expect(Math.max(...shares)).toBe(58);
  });
});
