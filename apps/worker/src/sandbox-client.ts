/** Client for the Python sandbox container (apps/sandbox/server.py). */

export interface SandboxRunResult {
  ok: boolean;
  output: string;
}

export interface SandboxCheckResult {
  ok: boolean;
  passed: number;
  total: number;
  feedback: string | null;
}

export interface SandboxIoTest {
  input: string;
  output: string;
}

export interface Sandbox {
  available(signal: AbortSignal): Promise<boolean>;
  /** Languages the sandbox can run, empty when it cannot be reached. */
  languages(signal: AbortSignal): Promise<string[]>;
  runPython(code: string, signal: AbortSignal): Promise<SandboxRunResult>;
  check(
    input: {
      code: string;
      ioTests: SandboxIoTest[];
      asserts: string[];
      language?: string;
    },
    signal: AbortSignal,
  ): Promise<SandboxCheckResult>;
  sameAnswer(
    a: string | null,
    b: string | null,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export class SandboxUnavailableError extends Error {
  constructor() {
    super("SANDBOX_UNAVAILABLE");
    this.name = "SandboxUnavailableError";
  }
}

/** Text comparison used when the sandbox (math-verify) cannot be reached. */
export function plainSameAnswer(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  const normalize = (value: string) =>
    value
      .replace(/\\(?:left|right|displaystyle|,|;|!|\s)/gu, "")
      .replace(/\\[dt]frac/gu, "\\frac")
      .replace(/\s+/gu, "")
      .replace(/^\$|\$$/gu, "");
  return normalize(a) === normalize(b);
}

export function createSandboxClient(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Sandbox {
  const base = baseUrl.replace(/\/+$/u, "");
  const post = async <T>(
    path: string,
    body: unknown,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<T> => {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      throw new SandboxUnavailableError();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SandboxUnavailableError();
    }
    return (await response.json()) as T;
  };

  const health = async (signal: AbortSignal): Promise<string[] | null> => {
    try {
      const response = await fetchImpl(`${base}/health`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = (await response.json()) as { languages?: unknown };
      return Array.isArray(body.languages)
        ? body.languages.filter((x): x is string => typeof x === "string")
        : ["python"];
    } catch {
      if (signal.aborted) throw signal.reason;
      return null;
    }
  };

  return {
    async available(signal) {
      return (await health(signal)) !== null;
    },
    async languages(signal) {
      return (await health(signal)) ?? [];
    },
    runPython(code, signal) {
      return post<SandboxRunResult>("/run", { code }, signal, 30_000);
    },
    check(input, signal) {
      return post<SandboxCheckResult>(
        "/check",
        {
          code: input.code,
          io_tests: input.ioTests,
          asserts: input.asserts,
          language: input.language ?? "python",
        },
        signal,
        180_000,
      );
    },
    async sameAnswer(a, b, signal) {
      if (a === null || b === null) return false;
      try {
        const result = await post<{ same: boolean }>(
          "/same",
          { a, b },
          signal,
          30_000,
        );
        return result.same === true;
      } catch (error) {
        if (signal.aborted) throw error;
        return plainSameAnswer(a, b);
      }
    },
  };
}
