import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";

/** A chunk owns [start, end); neighboring text is supplied as context only. */
export interface WorkspaceChunk {
  start: number;
  end: number;
  text: string;
  before: string;
  after: string;
}

/** Split on paragraph or line boundaries where possible, without losing text. */
export function splitWorkspaceChunks(
  text: string,
  size: number,
  overlap: number,
): WorkspaceChunk[] {
  if (
    !Number.isInteger(size) ||
    size < 2 ||
    !Number.isInteger(overlap) ||
    overlap < 0 ||
    overlap >= size
  ) {
    throw new Error("WORKSPACE_CHUNK_SETTINGS_INVALID");
  }
  const chunks: WorkspaceChunk[] = [];
  let start = 0;
  const safeBoundary = (position: number) => {
    if (
      position > 0 &&
      position < text.length &&
      /[\uD800-\uDBFF]/u.test(text[position - 1]!) &&
      /[\uDC00-\uDFFF]/u.test(text[position]!)
    )
      return position - 1;
    return position;
  };
  while (start < text.length) {
    let end = safeBoundary(Math.min(start + size, text.length));
    if (end < text.length) {
      const floor = start + Math.floor(size / 2);
      const paragraph = text.lastIndexOf("\n\n", end - 1);
      const line = text.lastIndexOf("\n", end - 1);
      const boundary =
        paragraph >= floor ? paragraph + 2 : line >= floor ? line + 1 : end;
      end = safeBoundary(Math.min(boundary, end));
    }
    if (end <= start) throw new Error("WORKSPACE_CHUNK_SETTINGS_INVALID");
    const beforeStart = safeBoundary(Math.max(0, start - overlap));
    const afterEnd = safeBoundary(Math.min(text.length, end + overlap));
    chunks.push({
      start,
      end,
      text: text.slice(start, end),
      before: text.slice(beforeStart, start),
      after: text.slice(end, afterEnd),
    });
    start = end;
  }
  return chunks;
}

/** vLLM KV blocks can be preallocated, so free GPU memory alone is insufficient. */
export function workspaceChunkConcurrency(
  metrics: string | null,
  maximum = 4,
): number {
  if (!Number.isInteger(maximum) || maximum < 1) return 1;
  if (!metrics) return 1;
  const find = (name: string): number | undefined => {
    const matches = [
      ...metrics.matchAll(
        new RegExp(
          `^${name}(?:\\{[^\\n]*\\})?[ \\t]+([0-9.eE+-]+)[ \\t]*$`,
          "gm",
        ),
      ),
    ];
    const values = matches.map((match) => Number(match[1]));
    return values.length > 0 && values.every(Number.isFinite)
      ? Math.max(...values)
      : undefined;
  };
  const cache = find("vllm:kv_cache_usage_perc");
  const running = find("vllm:num_requests_running");
  const waiting = find("vllm:num_requests_waiting");
  if (
    cache === undefined ||
    running === undefined ||
    waiting === undefined ||
    cache < 0 ||
    cache > 1 ||
    running < 0 ||
    waiting < 0
  )
    return 1;
  if (cache >= 0.7 || waiting > 0 || running > 0) return 1;
  return Math.min(maximum, cache < 0.4 ? 2 : 1);
}

/** Read metrics only from the configured vLLM origin. Fail closed on errors. */
export async function readWorkspaceVllmMetrics(
  baseUrl: string | undefined,
  apiKey: string | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return null;
    url.pathname = `${url.pathname.replace(/\/?v1\/?$/u, "").replace(/\/$/u, "")}/metrics`;
    url.search = "";
    url.hash = "";
    const response = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      redirect: "error",
    });
    if (!response.ok) return null;
    const text = await response.text();
    return text.length <= 1_000_000 ? text : null;
  } catch {
    return null;
  }
}

export interface WorkspaceHostMetrics {
  cpuPercent: number;
  ramUsedPercent: number;
  vramUsedPercent: number;
  gpuPercent: number;
}

export function parseWorkspaceResourceRecommendation(text: string): 1 | 2 {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "concurrency" in parsed &&
      (parsed.concurrency === 1 || parsed.concurrency === 2)
    )
      return parsed.concurrency;
  } catch {
    /* Use the conservative limit. */
  }
  return 1;
}

const telemetryScript = `import json,time,subprocess
def cpu():
 a=list(map(int,open('/proc/stat').readline().split()[1:])); return sum(a),a[3]+a[4]
t1,i1=cpu();time.sleep(0.2);t2,i2=cpu()
m={}
for line in open('/proc/meminfo'):
 p=line.split();m[p[0].rstrip(':')]=int(p[1])
g=subprocess.check_output(['nvidia-smi','--query-gpu=memory.used,memory.total,utilization.gpu','--format=csv,noheader,nounits'],text=True,timeout=2)
rows=[list(map(float,line.split(','))) for line in g.splitlines() if line.strip()]
print(json.dumps({'cpuPercent':100*(1-(i2-i1)/max(1,t2-t1)),'ramUsedPercent':100*(1-m['MemAvailable']/m['MemTotal']),'vramUsedPercent':max(100*r[0]/r[1] for r in rows),'gpuPercent':max(r[2] for r in rows)}))`;

/** Read-only telemetry, pinned to the configured Tailscale vLLM host and known SSH host key. */
export async function readWorkspaceHostMetrics(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<WorkspaceHostMetrics | null> {
  try {
    const host = env.SSH_HOST ?? "";
    const user = env.SSH_USER ?? "";
    const password = env.SSH_PASSWORD;
    const octets = host.split(".").map(Number);
    if (
      isIP(host) !== 4 ||
      octets[0] !== 100 ||
      octets[1]! < 64 ||
      octets[1]! > 127 ||
      !/^[a-z_][a-z0-9_-]*[$]?$/iu.test(user) ||
      !password ||
      new URL(env.PROMPTLAB_VLLM_BASE_URL ?? "").hostname !== host
    )
      return null;
    const encoded = Buffer.from(telemetryScript).toString("base64");
    const command = `python3 -c 'import base64;exec(base64.b64decode("${encoded}"))'`;
    const { stdout } = await promisify(execFile)(
      "sshpass",
      [
        "-e",
        "ssh",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "LogLevel=ERROR",
        `${user}@${host}`,
        command,
      ],
      {
        env: { ...process.env, SSHPASS: password },
        timeout: 6000,
        maxBuffer: 8192,
        signal,
      },
    );
    const result = JSON.parse(stdout) as WorkspaceHostMetrics;
    if (
      ![
        result.cpuPercent,
        result.ramUsedPercent,
        result.vramUsedPercent,
        result.gpuPercent,
      ].every(
        (n) =>
          typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100,
      )
    )
      return null;
    return result;
  } catch {
    return null;
  }
}

/** Limits are intentionally conservative; vLLM may already reserve most VRAM. */
export function workspaceResourceLimit(
  vllm: string | null,
  host: WorkspaceHostMetrics | null,
  maximum: number,
): number {
  if (
    !host ||
    host.cpuPercent >= 90 ||
    host.ramUsedPercent >= 90 ||
    host.vramUsedPercent >= 98 ||
    host.gpuPercent >= 95
  )
    return 1;
  return workspaceChunkConcurrency(vllm, maximum);
}

/** Execute independently addressable chunks with a bounded number in flight. */
export async function mapWorkspaceChunks<T>(
  chunks: readonly WorkspaceChunk[],
  concurrency: number,
  fn: (chunk: WorkspaceChunk, index: number) => Promise<T>,
): Promise<T[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("WORKSPACE_CHUNK_SETTINGS_INVALID");
  const results = new Array<T>(chunks.length);
  let next = 0;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
      while (failure === undefined && next < chunks.length) {
        const index = next++;
        try {
          results[index] = await fn(chunks[index]!, index);
        } catch (error) {
          failure = error ?? new Error("WORKSPACE_CHUNK_FAILED");
        }
      }
    }),
  );
  if (failure !== undefined) throw failure;
  return results;
}
