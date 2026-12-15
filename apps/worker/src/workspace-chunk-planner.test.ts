import { describe, expect, it } from "vitest";
import {
  mapWorkspaceChunks,
  parseWorkspaceResourceRecommendation,
  splitWorkspaceChunks,
  workspaceChunkConcurrency,
  workspaceResourceLimit,
} from "./workspace-chunk-planner.ts";

describe("workspace chunk planning", () => {
  it("preserves all text, Unicode and overlap ownership", () => {
    const text = "😀alpha\n\nbeta gamma\n中文 delta😀end";
    const chunks = splitWorkspaceChunks(text, 10, 3);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    for (const chunk of chunks) {
      expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
      expect(chunk.before).toBe(
        text.slice(chunk.start - chunk.before.length, chunk.start),
      );
      expect(chunk.after).toBe(
        text.slice(chunk.end, chunk.end + chunk.after.length),
      );
      expect(chunk.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
    }
  });

  it("gives each chunk enough neighboring text to keep boundary sentences intact", () => {
    const sentence =
      "Kalimat penuh yang sengaja dibuat panjang agar melintasi batas bagian dengan utuh. ";
    const text = Array.from(
      { length: 60 },
      (_, index) => `${index} ${sentence}`,
    ).join("");
    const chunks = splitWorkspaceChunks(text, 1000, 400);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.after.length).toBeGreaterThan(0);
      expect(chunk.after.length).toBeLessThanOrEqual(400);
    }
    for (const chunk of chunks.slice(1)) {
      expect(chunk.before.length).toBeGreaterThan(0);
      expect(chunk.before.length).toBeLessThanOrEqual(400);
    }
  });

  it("uses conservative concurrency with missing or busy metrics", () => {
    const idle =
      "vllm:kv_cache_usage_perc 0.2\nvllm:num_requests_running 0\nvllm:num_requests_waiting 0\n";
    expect(workspaceChunkConcurrency(idle)).toBe(2);
    expect(
      workspaceChunkConcurrency(idle.replace("waiting 0", "waiting 1")),
    ).toBe(1);
    expect(workspaceChunkConcurrency(idle.replace("0.2", "0.9"))).toBe(1);
    expect(workspaceChunkConcurrency(null)).toBe(1);
  });

  it("reduces concurrency when host metrics are unavailable or saturated", () => {
    const idle =
      "vllm:kv_cache_usage_perc 0.2\nvllm:num_requests_running 0\nvllm:num_requests_waiting 0\n";
    const host = {
      cpuPercent: 20,
      ramUsedPercent: 30,
      vramUsedPercent: 80,
      gpuPercent: 20,
    };
    expect(workspaceResourceLimit(idle, host, 2)).toBe(2);
    expect(workspaceResourceLimit(idle, null, 2)).toBe(1);
    for (const key of [
      "cpuPercent",
      "ramUsedPercent",
      "vramUsedPercent",
      "gpuPercent",
    ] as const) {
      expect(workspaceResourceLimit(idle, { ...host, [key]: 100 }, 2)).toBe(1);
    }
  });

  it("treats malformed or excessive agent recommendations conservatively", () => {
    expect(parseWorkspaceResourceRecommendation('{"concurrency":2}')).toBe(2);
    expect(parseWorkspaceResourceRecommendation('{"concurrency":12}')).toBe(1);
    expect(parseWorkspaceResourceRecommendation("not json")).toBe(1);
  });

  it("limits concurrent work and keeps input order", async () => {
    const chunks = splitWorkspaceChunks("abcdefghijklmnop", 4, 1);
    let active = 0;
    let peak = 0;
    const result = await mapWorkspaceChunks(chunks, 2, async (_, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return index;
    });
    expect(result).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
  });

  it("waits for in-flight work after an error and does not start more", async () => {
    const chunks = splitWorkspaceChunks("abcdefghijklmnop", 4, 1);
    const started: number[] = [];
    let completed = false;
    await expect(
      mapWorkspaceChunks(chunks, 2, async (_, index) => {
        started.push(index);
        if (index === 0) throw new Error("failed");
        await new Promise((resolve) => setTimeout(resolve, 5));
        completed = true;
      }),
    ).rejects.toThrow("failed");
    expect(completed).toBe(true);
    expect(started).toEqual([0, 1]);
  });
});
