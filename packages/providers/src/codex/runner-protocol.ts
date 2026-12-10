export const CODEX_RUNNER_MAX_FRAME_BYTES = 128 * 1024;
export const CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES = 64 * 1024;

export type CodexRunnerErrorCode =
  | "codex_isolation_unavailable"
  | "codex_cli_version_unsupported"
  | "app_server_unavailable"
  | "runner_busy"
  | "runner_protocol_error";

export interface CodexRunnerReadyFrame {
  type: "ready";
  cliVersion: string;
  codexHomeFingerprint: string;
  isolationPolicyVersion: string;
  egressPolicyVersion: string;
}

export type CodexRunnerServerFrame =
  | CodexRunnerReadyFrame
  | { type: "stdout"; data: string }
  | { type: "exit"; code: number | null; signal: string | null }
  | { type: "error"; code: CodexRunnerErrorCode; message: string };

export type CodexRunnerClientFrame =
  | { type: "stdin"; data: string }
  | { type: "close" }
  | { type: "cancel" };

export class CodexRunnerProtocolError extends Error {
  constructor(message = "Invalid Codex runner protocol frame.") {
    super(message);
    this.name = "CodexRunnerProtocolError";
  }
}

export function encodeCodexRunnerFrame(
  frame: CodexRunnerClientFrame | CodexRunnerServerFrame,
): Buffer {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  if (payload.length === 0 || payload.length > CODEX_RUNNER_MAX_FRAME_BYTES) {
    throw new CodexRunnerProtocolError("Codex runner frame exceeded its limit.");
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/** Incremental length-prefixed JSON decoder shared by both socket endpoints. */
export class CodexRunnerFrameDecoder {
  private pending = Buffer.alloc(0);

  constructor(
    private readonly onFrame: (frame: unknown) => void,
    private readonly onError: (error: CodexRunnerProtocolError) => void,
  ) {}

  push(input: Buffer): void {
    if (this.pending.length > 0) {
      this.pending = Buffer.concat([this.pending, input]);
      input = this.pending;
    }

    let offset = 0;
    try {
      while (input.length - offset >= 4) {
        const frameLength = input.readUInt32BE(offset);
        if (frameLength === 0 || frameLength > CODEX_RUNNER_MAX_FRAME_BYTES) {
          throw new CodexRunnerProtocolError(
            "Codex runner frame exceeded its limit.",
          );
        }
        const frameEnd = offset + 4 + frameLength;
        if (frameEnd > input.length) break;
        const parsed: unknown = JSON.parse(
          input.toString("utf8", offset + 4, frameEnd),
        );
        this.onFrame(parsed);
        offset = frameEnd;
      }
      this.pending = Buffer.from(input.subarray(offset));
      if (this.pending.length > CODEX_RUNNER_MAX_FRAME_BYTES + 4) {
        throw new CodexRunnerProtocolError(
          "Codex runner frame exceeded its limit.",
        );
      }
    } catch (error) {
      this.pending = Buffer.alloc(0);
      this.onError(
        error instanceof CodexRunnerProtocolError
          ? error
          : new CodexRunnerProtocolError(),
      );
    }
  }
}

export function parseCodexRunnerClientFrame(
  value: unknown,
): CodexRunnerClientFrame {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new CodexRunnerProtocolError();
  }
  if (value.type === "stdin") {
    if (!hasExactKeys(value, ["type", "data"]) || typeof value.data !== "string") {
      throw new CodexRunnerProtocolError();
    }
    const data = decodeBase64(value.data);
    if (data.length > CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES) {
      throw new CodexRunnerProtocolError("Codex runner input exceeded its limit.");
    }
    return { type: "stdin", data: value.data };
  }
  if (value.type === "close" || value.type === "cancel") {
    if (!hasExactKeys(value, ["type"])) throw new CodexRunnerProtocolError();
    return { type: value.type };
  }
  throw new CodexRunnerProtocolError();
}

export function parseCodexRunnerServerFrame(
  value: unknown,
): CodexRunnerServerFrame {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new CodexRunnerProtocolError();
  }
  if (value.type === "ready") {
    if (
      !hasExactKeys(value, [
        "type",
        "cliVersion",
        "codexHomeFingerprint",
        "isolationPolicyVersion",
        "egressPolicyVersion",
      ]) ||
      typeof value.cliVersion !== "string" ||
      typeof value.codexHomeFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/u.test(value.codexHomeFingerprint) ||
      typeof value.isolationPolicyVersion !== "string" ||
      typeof value.egressPolicyVersion !== "string"
    ) {
      throw new CodexRunnerProtocolError();
    }
    return value as unknown as CodexRunnerReadyFrame;
  }
  if (value.type === "stdout") {
    if (!hasExactKeys(value, ["type", "data"]) || typeof value.data !== "string") {
      throw new CodexRunnerProtocolError();
    }
    const data = decodeBase64(value.data);
    if (data.length > CODEX_RUNNER_MAX_STREAM_CHUNK_BYTES) {
      throw new CodexRunnerProtocolError("Codex runner output exceeded its limit.");
    }
    return { type: "stdout", data: value.data };
  }
  if (value.type === "exit") {
    if (
      !hasExactKeys(value, ["type", "code", "signal"]) ||
      !(value.code === null || Number.isInteger(value.code)) ||
      !(value.signal === null || typeof value.signal === "string")
    ) {
      throw new CodexRunnerProtocolError();
    }
    return {
      type: "exit",
      code: value.code as number | null,
      signal: value.signal as string | null,
    };
  }
  if (value.type === "error") {
    const errorCodes = new Set<CodexRunnerErrorCode>([
      "codex_isolation_unavailable",
      "codex_cli_version_unsupported",
      "app_server_unavailable",
      "runner_busy",
      "runner_protocol_error",
    ]);
    if (
      !hasExactKeys(value, ["type", "code", "message"]) ||
      typeof value.code !== "string" ||
      !errorCodes.has(value.code as CodexRunnerErrorCode) ||
      typeof value.message !== "string" ||
      value.message.length > 256
    ) {
      throw new CodexRunnerProtocolError();
    }
    return {
      type: "error",
      code: value.code as CodexRunnerErrorCode,
      message: value.message,
    };
  }
  throw new CodexRunnerProtocolError();
}

function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new CodexRunnerProtocolError();
  }
  const data = Buffer.from(value, "base64");
  if (data.toString("base64") !== value) throw new CodexRunnerProtocolError();
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}
