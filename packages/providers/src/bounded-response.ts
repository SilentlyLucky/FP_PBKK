export type BoundedResponseReadFailure =
  "too_large" | "aborted" | "read_failed";

export class BoundedResponseReadError extends Error {
  constructor(readonly reason: BoundedResponseReadFailure) {
    super(`Bounded response read failed: ${reason}`);
    this.name = "BoundedResponseReadError";
  }
}

const RESPONSE_CLEANUP_WAIT_MS = 50;

export async function enforceResponseContentLengthLimit(
  response: Response,
  maxBytes: number,
): Promise<void> {
  const rawLength = response.headers.get("content-length");
  if (!rawLength || !/^\d+$/.test(rawLength)) return;
  const declaredLength = Number(rawLength);
  if (!Number.isSafeInteger(declaredLength) || declaredLength <= maxBytes)
    return;
  await cancelResponseBodyBounded(response.body);
  throw new BoundedResponseReadError("too_large");
}

export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  await enforceResponseContentLengthLimit(response, maxBytes);
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let reachedEnd = false;
  try {
    while (true) {
      const { value, done } = await readWithAbort(reader, signal);
      if (done) {
        reachedEnd = true;
        break;
      }
      if (!value?.byteLength) continue;
      if (value.byteLength > maxBytes - totalBytes) {
        throw new BoundedResponseReadError("too_large");
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch (error) {
    if (!reachedEnd) await cancelReaderBounded(reader);
    if (error instanceof BoundedResponseReadError) throw error;
    if (signal.aborted) throw new BoundedResponseReadError("aborted");
    throw new BoundedResponseReadError("read_failed");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // An unresolved read may remain after an aborting stream's cancel hangs.
    }
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function cancelReaderBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  await settleCleanup(() => reader.cancel());
}

export async function cancelResponseBodyBounded(
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (!body) return;
  await settleCleanup(() => body.cancel());
}

async function settleCleanup(operation: () => Promise<unknown>): Promise<void> {
  let pending: Promise<unknown>;
  try {
    pending = operation().catch(() => undefined);
  } catch {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RESPONSE_CLEANUP_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
