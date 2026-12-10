import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const CAMPUS_TOKENIZER_WORKER_TIMEOUT_MS = 15_000;
export const CAMPUS_TOKENIZER_CACHE_TTL_MS = 5 * 60_000;
export const CAMPUS_TOKENIZER_CACHE_MAX_ENTRIES = 128;
export const CAMPUS_TOKENIZER_ADAPTER_VERSION = "campus-qwen-chat-template-v1";

const MAX_TOKENIZER_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_TOKENIZER_OUTPUT_BYTES = 4 * 1024;

function defaultTokenizerWorkerPath(): string {
  return fileURLToPath(
    new URL("./campus-tokenizer-worker.py", import.meta.url),
  );
}

export type CampusTokenAccountingMode = "off" | "reference" | "required";
export type CampusTokenCountStatus =
  "disabled" | "unavailable" | "reference" | "attested";

export interface CampusTokenAccountingConfig {
  readonly mode: CampusTokenAccountingMode;
  /** Absolute path to an already-installed local tokenizer directory. */
  readonly tokenizerPath?: string;
  /** Model repository ID, for example `Qwen/Qwen3-14B`. */
  readonly tokenizerId?: string;
  /** Expected tokenizer snapshot/revision, normally a 40-character commit. */
  readonly tokenizerRevision?: string;
  /** Exact Transformers/tokenizers backend version reviewed for this count. */
  readonly tokenizerBackendVersion?: string;
  /** Expected SHA-256 of the local tokenizer.json file. */
  readonly tokenizerSha256?: string;
  /** Requested gateway model name this tokenizer was reviewed against. */
  readonly gatewayModel?: string;
  /** SHA-256 of the reviewed gateway chat template. */
  readonly gatewayTemplateSha256?: string;
}

export interface CampusTokenizerIdentity {
  readonly adapterVersion: string;
  readonly id: string | null;
  readonly revision: string | null;
  readonly tokenizerSha256: string | null;
  readonly templateSha256: string | null;
  readonly backendVersion: string | null;
}

export interface CampusTokenAccountingMeasurement {
  readonly status: CampusTokenCountStatus;
  readonly reasonCode?: string;
  readonly renderedPromptTokens: number | null;
  /** Request-format schema counted separately; it may be applied as grammar, not prompt text. */
  readonly requestSchemaTokens: number | null;
  readonly tokenizer: CampusTokenizerIdentity;
}

export interface CampusRequestTelemetry {
  readonly schemaVersion: "campus-request-telemetry-v1";
  readonly provider: "campus_gateway";
  readonly requestedModel: string;
  readonly outcome: "succeeded" | "failed";
  readonly failureCode?: string;
  readonly input: {
    readonly serializedUtf8Bytes: number;
    readonly conservativeUpperBoundTokens: number;
    readonly tokenCountStatus: CampusTokenCountStatus;
    readonly tokenCountReasonCode?: string;
    readonly renderedPromptTokens: number | null;
    readonly requestSchemaTokens: number | null;
  };
  readonly tokenizer: CampusTokenizerIdentity;
  readonly usage: {
    readonly inputTokens: number | null;
    readonly inputStatus: "reported" | "unknown";
    readonly outputTokens: number | null;
    readonly outputStatus: "reported" | "unknown";
    readonly promptTokenDifference: number | null;
  };
  readonly latencyMs: number;
}

interface TokenizerWorkerRequest {
  readonly tokenizerPath: string;
  readonly tokenizerId?: string;
  readonly messages: unknown[];
  readonly tools?: unknown[];
  readonly response_format?: unknown;
  readonly think?: unknown;
  readonly requireAttestation?: boolean;
}

interface TokenizerWorkerResult {
  readonly status: "counted" | "unavailable";
  readonly reasonCode?: string;
  readonly renderedPromptTokens?: number;
  readonly requestSchemaTokens?: number | null;
  readonly tokenizerId?: string;
  readonly revision?: string;
  readonly tokenizerSha256?: string;
  readonly templateSha256?: string;
  readonly backendVersion?: string;
}

interface CachedMeasurement {
  readonly expiresAt: number;
  readonly result: TokenizerWorkerResult;
}

const measurements = new Map<string, CachedMeasurement>();

export function campusTokenAccountingConfigurationFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CampusTokenAccountingConfig {
  const tokenizerPath = env.PROMPTLAB_CAMPUS_TOKENIZER_PATH?.trim();
  const rawMode = env.PROMPTLAB_CAMPUS_TOKENIZER_MODE?.trim().toLowerCase();
  const mode = rawMode ? rawMode : tokenizerPath ? "reference" : "off";
  if (mode !== "off" && mode !== "reference" && mode !== "required") {
    throw new Error("CAMPUS_TOKENIZER_MODE_INVALID");
  }
  if (
    tokenizerPath &&
    (!isAbsolute(tokenizerPath) || tokenizerPath.length > 2048)
  ) {
    throw new Error("CAMPUS_TOKENIZER_PATH_INVALID");
  }

  const tokenizerId = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_ID,
    /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/,
    "CAMPUS_TOKENIZER_ID_INVALID",
  );
  const tokenizerRevision = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_REVISION,
    /^[A-Fa-f0-9]{40,64}$/,
    "CAMPUS_TOKENIZER_REVISION_INVALID",
  )?.toLowerCase();
  const tokenizerBackendVersion = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_BACKEND_VERSION,
    /^[A-Za-z0-9._;/-]{1,128}$/,
    "CAMPUS_TOKENIZER_BACKEND_VERSION_INVALID",
  );
  const tokenizerSha256 = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_SHA256,
    /^[A-Fa-f0-9]{64}$/,
    "CAMPUS_TOKENIZER_SHA256_INVALID",
  )?.toLowerCase();
  const gatewayModel = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_GATEWAY_MODEL,
    /^[A-Za-z0-9._:/+-]{1,128}$/,
    "CAMPUS_TOKENIZER_GATEWAY_MODEL_INVALID",
  );
  const gatewayTemplateSha256 = boundedIdentifier(
    env.PROMPTLAB_CAMPUS_TOKENIZER_GATEWAY_TEMPLATE_SHA256,
    /^[A-Fa-f0-9]{64}$/,
    "CAMPUS_TOKENIZER_GATEWAY_TEMPLATE_SHA256_INVALID",
  )?.toLowerCase();

  return {
    mode,
    ...(tokenizerPath ? { tokenizerPath } : {}),
    ...(tokenizerId ? { tokenizerId } : {}),
    ...(tokenizerRevision ? { tokenizerRevision } : {}),
    ...(tokenizerBackendVersion ? { tokenizerBackendVersion } : {}),
    ...(tokenizerSha256 ? { tokenizerSha256 } : {}),
    ...(gatewayModel ? { gatewayModel } : {}),
    ...(gatewayTemplateSha256 ? { gatewayTemplateSha256 } : {}),
  };
}

function boundedIdentifier(
  value: string | undefined,
  pattern: RegExp,
  errorCode: string,
): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (!pattern.test(normalized)) throw new Error(errorCode);
  return normalized;
}

function unavailable(reasonCode: string): TokenizerWorkerResult {
  return { status: "unavailable", reasonCode };
}

function normalizeWorkerResult(value: unknown): TokenizerWorkerResult {
  if (typeof value !== "object" || value === null) {
    return unavailable("TOKENIZER_OUTPUT_INVALID");
  }
  const result = value as Record<string, unknown>;
  if (result.status === "unavailable") {
    return unavailable(
      typeof result.reasonCode === "string" &&
        /^[A-Z0-9_]{1,64}$/.test(result.reasonCode)
        ? result.reasonCode
        : "TOKENIZER_UNAVAILABLE",
    );
  }
  if (
    result.status !== "counted" ||
    !Number.isSafeInteger(result.renderedPromptTokens) ||
    (result.renderedPromptTokens as number) < 0 ||
    (result.renderedPromptTokens as number) > 1_000_000 ||
    typeof result.tokenizerId !== "string" ||
    result.tokenizerId.length > 180 ||
    typeof result.revision !== "string" ||
    result.revision.length > 64 ||
    !isSha256(result.tokenizerSha256) ||
    !isSha256(result.templateSha256) ||
    typeof result.backendVersion !== "string" ||
    result.backendVersion.length > 128 ||
    (result.requestSchemaTokens !== null &&
      result.requestSchemaTokens !== undefined &&
      (!Number.isSafeInteger(result.requestSchemaTokens) ||
        (result.requestSchemaTokens as number) < 0 ||
        (result.requestSchemaTokens as number) > 1_000_000))
  ) {
    return unavailable("TOKENIZER_OUTPUT_INVALID");
  }
  return {
    status: "counted",
    renderedPromptTokens: result.renderedPromptTokens as number,
    requestSchemaTokens:
      typeof result.requestSchemaTokens === "number"
        ? result.requestSchemaTokens
        : null,
    tokenizerId: result.tokenizerId,
    revision: result.revision,
    tokenizerSha256: result.tokenizerSha256,
    templateSha256: result.templateSha256,
    backendVersion: result.backendVersion,
  };
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[A-Fa-f0-9]{64}$/.test(value);
}

function unavailableMeasurement(
  reasonCode: string,
  tokenizer: CampusTokenizerIdentity = {
    adapterVersion: CAMPUS_TOKENIZER_ADAPTER_VERSION,
    id: null,
    revision: null,
    tokenizerSha256: null,
    templateSha256: null,
    backendVersion: null,
  },
): CampusTokenAccountingMeasurement {
  return {
    status: "unavailable",
    reasonCode,
    renderedPromptTokens: null,
    requestSchemaTokens: null,
    tokenizer,
  };
}

export function disabledCampusTokenAccountingMeasurement(): CampusTokenAccountingMeasurement {
  return {
    status: "disabled",
    renderedPromptTokens: null,
    requestSchemaTokens: null,
    tokenizer: {
      adapterVersion: CAMPUS_TOKENIZER_ADAPTER_VERSION,
      id: null,
      revision: null,
      tokenizerSha256: null,
      templateSha256: null,
      backendVersion: null,
    },
  };
}

function workerResultMeasurement(
  result: TokenizerWorkerResult,
  config: CampusTokenAccountingConfig,
  requestedModel: string,
): CampusTokenAccountingMeasurement {
  if (result.status !== "counted") {
    return unavailableMeasurement(result.reasonCode ?? "TOKENIZER_UNAVAILABLE");
  }

  const tokenizer: CampusTokenizerIdentity = {
    adapterVersion: CAMPUS_TOKENIZER_ADAPTER_VERSION,
    id: result.tokenizerId ?? null,
    revision: result.revision ?? null,
    tokenizerSha256: result.tokenizerSha256 ?? null,
    templateSha256: result.templateSha256 ?? null,
    backendVersion: result.backendVersion ?? null,
  };
  if (config.mode !== "required") {
    return {
      status: "reference",
      renderedPromptTokens: result.renderedPromptTokens ?? null,
      requestSchemaTokens: result.requestSchemaTokens ?? null,
      tokenizer,
    };
  }

  const pinsPresent = Boolean(
    config.tokenizerId &&
    config.tokenizerRevision &&
    config.tokenizerBackendVersion &&
    config.tokenizerSha256 &&
    config.gatewayModel &&
    config.gatewayTemplateSha256,
  );
  if (!pinsPresent) {
    return unavailableMeasurement("TOKENIZER_ATTESTATION_MISSING", tokenizer);
  }
  const pinsMatch =
    config.gatewayModel === requestedModel &&
    config.tokenizerId === result.tokenizerId &&
    config.tokenizerRevision === result.revision &&
    config.tokenizerBackendVersion === result.backendVersion &&
    config.tokenizerSha256?.toLowerCase() ===
      result.tokenizerSha256?.toLowerCase() &&
    config.gatewayTemplateSha256?.toLowerCase() ===
      result.templateSha256?.toLowerCase() &&
    /qwen3/i.test(requestedModel) &&
    /14b/i.test(requestedModel);
  if (!pinsMatch) {
    return unavailableMeasurement("TOKENIZER_ATTESTATION_MISMATCH", tokenizer);
  }
  return {
    status: "attested",
    renderedPromptTokens: result.renderedPromptTokens ?? null,
    requestSchemaTokens: result.requestSchemaTokens ?? null,
    tokenizer,
  };
}

function cacheKey(
  body: string,
  requestedModel: string,
  config: CampusTokenAccountingConfig,
  localIdentity: LocalTokenizerIdentity,
): string {
  return createHash("sha256")
    .update(
      [
        requestedModel,
        config.tokenizerPath ?? "",
        config.tokenizerId ?? "",
        config.tokenizerRevision ?? "",
        config.tokenizerBackendVersion ?? "",
        config.tokenizerSha256 ?? "",
        config.gatewayModel ?? "",
        config.gatewayTemplateSha256 ?? "",
        localIdentity.modelId,
        localIdentity.revision,
        localIdentity.tokenizerSha256,
        localIdentity.templateSha256,
        body,
      ].join("\0"),
    )
    .digest("hex");
}

interface LocalTokenizerIdentity {
  readonly modelId: string;
  readonly revision: string;
  readonly tokenizerSha256: string;
  readonly templateSha256: string;
}

function localTokenizerIdentity(
  config: CampusTokenAccountingConfig,
): LocalTokenizerIdentity | null {
  const tokenizerPath = config.tokenizerPath;
  if (!tokenizerPath) return null;
  try {
    const tokenizerJsonPath = `${tokenizerPath}/tokenizer.json`;
    const tokenizerConfigPath = `${tokenizerPath}/tokenizer_config.json`;
    const tokenizerStat = statSync(tokenizerJsonPath);
    const configStat = statSync(tokenizerConfigPath);
    if (
      tokenizerStat.size > 32 * 1024 * 1024 ||
      configStat.size > 1024 * 1024
    ) {
      return null;
    }
    const tokenizerSha256 = createHash("sha256")
      .update(readFileSync(tokenizerJsonPath))
      .digest("hex");
    const rawConfig = JSON.parse(readFileSync(tokenizerConfigPath, "utf8")) as {
      name_or_path?: unknown;
      _commit_hash?: unknown;
      chat_template?: unknown;
    };
    let template = rawConfig.chat_template;
    if (typeof template === "object" && template !== null) {
      template = (template as Record<string, unknown>).default;
    }
    if (typeof template !== "string" || !template) return null;
    const templateSha256 = createHash("sha256").update(template).digest("hex");

    let modelId =
      typeof rawConfig.name_or_path === "string" &&
      /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(rawConfig.name_or_path)
        ? rawConfig.name_or_path
        : "unknown";
    const cacheModel = tokenizerPath
      .split(/[\\/]/)
      .find((part) => part.startsWith("models--"));
    if (modelId === "unknown" && cacheModel) {
      const [organization, repository] = cacheModel
        .slice("models--".length)
        .split("--", 2);
      if (organization && repository) modelId = `${organization}/${repository}`;
    }

    let revision =
      typeof rawConfig._commit_hash === "string" &&
      /^[A-Fa-f0-9]{40,64}$/.test(rawConfig._commit_hash)
        ? rawConfig._commit_hash.toLowerCase()
        : "unknown";
    if (revision === "unknown") {
      const parts = tokenizerPath.split(/[\\/]/);
      const snapshotsIndex = parts.lastIndexOf("snapshots");
      const snapshot =
        snapshotsIndex >= 0 ? parts[snapshotsIndex + 1] : undefined;
      if (snapshot && /^[A-Fa-f0-9]{40,64}$/.test(snapshot)) {
        revision = snapshot.toLowerCase();
      }
    }
    // Avoid exposing a path-derived name if this is an unmanaged local folder.
    if (modelId === "unknown")
      modelId = config.tokenizerId ?? "local-tokenizer";
    return { modelId, revision, tokenizerSha256, templateSha256 };
  } catch {
    return null;
  }
}

function readCache(
  key: string,
  now = Date.now(),
): TokenizerWorkerResult | null {
  const entry = measurements.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    measurements.delete(key);
    return null;
  }
  measurements.delete(key);
  measurements.set(key, entry);
  return entry.result;
}

function writeCache(
  key: string,
  result: TokenizerWorkerResult,
  now = Date.now(),
): void {
  if (result.status !== "counted") return;
  measurements.delete(key);
  measurements.set(key, {
    expiresAt: now + CAMPUS_TOKENIZER_CACHE_TTL_MS,
    result,
  });
  while (measurements.size > CAMPUS_TOKENIZER_CACHE_MAX_ENTRIES) {
    const oldest = measurements.keys().next().value;
    if (oldest === undefined) break;
    measurements.delete(oldest);
  }
}

export function clearCampusTokenAccountingCache(): void {
  measurements.clear();
}

export type CampusTokenizerWorker = (
  request: TokenizerWorkerRequest,
  signal?: AbortSignal,
) => Promise<TokenizerWorkerResult>;

export async function measureCampusRequestTokenAccounting(
  input: {
    readonly body: string;
    readonly requestedModel: string;
    readonly config: CampusTokenAccountingConfig;
    readonly signal?: AbortSignal;
  },
  runWorker: CampusTokenizerWorker = runCampusTokenizerWorker,
): Promise<CampusTokenAccountingMeasurement> {
  if (input.config.mode === "off") {
    return disabledCampusTokenAccountingMeasurement();
  }
  if (input.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (!input.config.tokenizerPath || !isAbsolute(input.config.tokenizerPath)) {
    return unavailableMeasurement("TOKENIZER_PATH_UNCONFIGURED");
  }
  try {
    if (
      !existsSync(input.config.tokenizerPath) ||
      !statSync(input.config.tokenizerPath).isDirectory()
    ) {
      return unavailableMeasurement("TOKENIZER_PATH_UNAVAILABLE");
    }
  } catch {
    return unavailableMeasurement("TOKENIZER_PATH_UNAVAILABLE");
  }
  if (input.config.mode === "required") {
    if (
      !input.config.tokenizerId ||
      !input.config.tokenizerRevision ||
      !input.config.tokenizerBackendVersion ||
      !input.config.tokenizerSha256 ||
      !input.config.gatewayModel ||
      !input.config.gatewayTemplateSha256
    ) {
      return unavailableMeasurement("TOKENIZER_ATTESTATION_MISSING");
    }
    if (
      input.config.gatewayModel !== input.requestedModel ||
      !/qwen3/i.test(input.requestedModel) ||
      !/14b/i.test(input.requestedModel)
    ) {
      return unavailableMeasurement("TOKENIZER_MODEL_MISMATCH");
    }
  }

  const inputBytes = Buffer.byteLength(input.body, "utf8");
  if (inputBytes > MAX_TOKENIZER_INPUT_BYTES) {
    return unavailableMeasurement("TOKENIZER_INPUT_TOO_LARGE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.body) as unknown;
  } catch {
    return unavailableMeasurement("TOKENIZER_INPUT_INVALID");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as Record<string, unknown>).messages)
  ) {
    return unavailableMeasurement("TOKENIZER_MESSAGES_INVALID");
  }
  const requestBody = parsed as Record<string, unknown>;
  const workerRequest: TokenizerWorkerRequest = {
    tokenizerPath: input.config.tokenizerPath,
    ...(input.config.tokenizerId
      ? { tokenizerId: input.config.tokenizerId }
      : {}),
    ...(input.config.mode === "required" ? { requireAttestation: true } : {}),
    messages: requestBody.messages as unknown[],
    ...(Array.isArray(requestBody.tools) ? { tools: requestBody.tools } : {}),
    ...(requestBody.response_format !== undefined
      ? { response_format: requestBody.response_format }
      : {}),
    ...(requestBody.think !== undefined ? { think: requestBody.think } : {}),
  };
  const localIdentity = localTokenizerIdentity(input.config);
  if (!localIdentity)
    return unavailableMeasurement("TOKENIZER_IDENTITY_UNAVAILABLE");
  const key = cacheKey(
    input.body,
    input.requestedModel,
    input.config,
    localIdentity,
  );
  const cached = readCache(key);
  const result = cached ?? (await runWorker(workerRequest, input.signal));
  if (!cached) writeCache(key, result);
  return workerResultMeasurement(result, input.config, input.requestedModel);
}

interface WorkerRunOptions {
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly spawnProcess?: typeof spawn;
}

export function runCampusTokenizerWorker(
  request: TokenizerWorkerRequest,
  signal?: AbortSignal,
  options: WorkerRunOptions = {},
): Promise<TokenizerWorkerResult> {
  const workerPath = options.workerPath ?? defaultTokenizerWorkerPath();
  const timeoutMs = Math.min(
    CAMPUS_TOKENIZER_WORKER_TIMEOUT_MS,
    Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
      ? Math.max(1, options.timeoutMs!)
      : CAMPUS_TOKENIZER_WORKER_TIMEOUT_MS,
  );
  const childEnvironment: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    HF_HOME: process.env.HF_HOME ?? "",
    HUGGINGFACE_HUB_CACHE: process.env.HUGGINGFACE_HUB_CACHE ?? "",
    TRANSFORMERS_CACHE: process.env.TRANSFORMERS_CACHE ?? "",
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    TOKENIZERS_PARALLELISM: "false",
    PYTHONNOUSERSITE: "1",
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = (options.spawnProcess ?? spawn)("python3", ["-I", workerPath], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnvironment,
    }) as ChildProcessWithoutNullStreams;
  } catch {
    return Promise.resolve(unavailable("TOKENIZER_PROCESS_UNAVAILABLE"));
  }

  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload, "utf8") > MAX_TOKENIZER_INPUT_BYTES) {
    child.kill("SIGKILL");
    return Promise.resolve(unavailable("TOKENIZER_INPUT_TOO_LARGE"));
  }
  return new Promise((resolve, reject) => {
    let stdout = Buffer.alloc(0);
    let settled = false;
    const finish = (result: TokenizerWorkerResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      resolve(result);
    };
    const abort = (): void => {
      child.kill("SIGKILL");
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(unavailable("TOKENIZER_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdout.byteLength + bytes.byteLength > MAX_TOKENIZER_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish(unavailable("TOKENIZER_OUTPUT_TOO_LARGE"));
        return;
      }
      stdout = Buffer.concat([stdout, bytes]);
    });
    child.stderr.on("data", () => undefined);
    child.once("error", () =>
      finish(unavailable("TOKENIZER_PROCESS_UNAVAILABLE")),
    );
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(unavailable("TOKENIZER_BACKEND_FAILED"));
        return;
      }
      try {
        finish(
          normalizeWorkerResult(JSON.parse(stdout.toString("utf8")) as unknown),
        );
      } catch {
        finish(unavailable("TOKENIZER_OUTPUT_INVALID"));
      }
    });
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    child.stdin.once("error", () =>
      finish(unavailable("TOKENIZER_PROCESS_FAILED")),
    );
    child.stdin.end(payload);
  });
}

export function campusRequestTelemetry(input: {
  readonly requestedModel: string;
  readonly outcome: "succeeded" | "failed";
  readonly failureCode?: string;
  readonly serializedUtf8Bytes: number;
  readonly conservativeUpperBoundTokens: number;
  readonly tokenAccounting: CampusTokenAccountingMeasurement;
  readonly reportedInputTokens?: number;
  readonly reportedOutputTokens?: number;
  readonly latencyMs: number;
}): CampusRequestTelemetry {
  const inputTokens = nonnegativeInteger(input.reportedInputTokens);
  const outputTokens = nonnegativeInteger(input.reportedOutputTokens);
  const model = safeMetadataLabel(input.requestedModel, 128);
  const failureCode = input.failureCode
    ? safeMetadataLabel(input.failureCode, 64)
    : undefined;
  return {
    schemaVersion: "campus-request-telemetry-v1",
    provider: "campus_gateway",
    requestedModel: model,
    outcome: input.outcome,
    ...(failureCode ? { failureCode } : {}),
    input: {
      serializedUtf8Bytes: nonnegativeInteger(input.serializedUtf8Bytes) ?? 0,
      conservativeUpperBoundTokens:
        nonnegativeInteger(input.conservativeUpperBoundTokens) ?? 0,
      tokenCountStatus: input.tokenAccounting.status,
      ...(input.tokenAccounting.reasonCode
        ? {
            tokenCountReasonCode: safeMetadataLabel(
              input.tokenAccounting.reasonCode,
              64,
            ),
          }
        : {}),
      renderedPromptTokens: input.tokenAccounting.renderedPromptTokens,
      requestSchemaTokens: input.tokenAccounting.requestSchemaTokens,
    },
    tokenizer: {
      adapterVersion: CAMPUS_TOKENIZER_ADAPTER_VERSION,
      id: input.tokenAccounting.tokenizer.id
        ? safeMetadataLabel(input.tokenAccounting.tokenizer.id, 180)
        : null,
      revision: input.tokenAccounting.tokenizer.revision
        ? safeMetadataLabel(input.tokenAccounting.tokenizer.revision, 64)
        : null,
      tokenizerSha256: isSha256(input.tokenAccounting.tokenizer.tokenizerSha256)
        ? input.tokenAccounting.tokenizer.tokenizerSha256.toLowerCase()
        : null,
      templateSha256: isSha256(input.tokenAccounting.tokenizer.templateSha256)
        ? input.tokenAccounting.tokenizer.templateSha256.toLowerCase()
        : null,
      backendVersion: input.tokenAccounting.tokenizer.backendVersion
        ? safeMetadataLabel(input.tokenAccounting.tokenizer.backendVersion, 128)
        : null,
    },
    usage: {
      inputTokens,
      inputStatus: inputTokens === null ? "unknown" : "reported",
      outputTokens,
      outputStatus: outputTokens === null ? "unknown" : "reported",
      promptTokenDifference:
        inputTokens !== null &&
        input.tokenAccounting.renderedPromptTokens !== null
          ? inputTokens - input.tokenAccounting.renderedPromptTokens
          : null,
    },
    latencyMs: nonnegativeInteger(input.latencyMs) ?? 0,
  };
}

function nonnegativeInteger(value: number | undefined): number | null {
  return Number.isSafeInteger(value) && value! >= 0 ? value! : null;
}

function safeMetadataLabel(value: string, maxLength: number): string {
  return value.replace(/[^A-Za-z0-9._:/+-]/g, "_").slice(0, maxLength);
}
