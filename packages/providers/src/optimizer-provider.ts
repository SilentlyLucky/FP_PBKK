import {
  OptimizerProviderIdSchema,
  type ChatCompletionRequestInput,
  type OptimizerProviderId,
  type ProviderCompletion,
} from "@promptlab/contracts";

import {
  API_MODEL_PROVIDER_IDS,
  ApiModelProvider,
  apiModelProviderStatusFromEnvironment,
  type ApiModelProviderId,
} from "./api-model-provider.js";
import {
  CampusChatProvider,
  campusAdmissionDirectoryFromEnvironment,
  campusProviderLimitsFromEnvironment,
  campusOptimizerTimeoutMsFromEnvironment,
} from "./campus.js";
import type { CampusRequestTelemetry } from "./campus-token-accounting.js";
import { claudeCliLoginFingerprint } from "./claude-cli-login.js";
import {
  CLAUDE_CLI_ENVIRONMENT_NAMES,
  claudeCliCredentialFromEnvironment,
  claudeCliProviderFromEnvironment,
  claudeCliStatusFromEnvironment,
} from "./claude-cli-provider.js";
import {
  campusCredentialFingerprint,
  campusCredentialFingerprintFromSnapshot,
} from "./campus-verification.js";

const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

function safeDefaultModel(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = environmentValue(env, name);
  return value && safeModel(value) ? value : null;
}

function numberSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(environmentValue(env, name));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export interface OptimizerProviderStatus {
  readonly provider: OptimizerProviderId;
  readonly keyConfigured: boolean;
  readonly defaultModel: string | null;
  readonly models: readonly string[];
  readonly configurationError: string | null;
}

export interface OptimizerRequestOptions {
  readonly signal?: AbortSignal;
  readonly beforeRequest?: () => void | Promise<void>;
  readonly onRequestStart?: () => void;
  readonly onTelemetry?: (event: CampusRequestTelemetry) => void;
}

export interface OptimizerChatProvider {
  readonly provider: OptimizerProviderId;
  complete(
    request: ChatCompletionRequestInput,
    options?: OptimizerRequestOptions,
  ): Promise<ProviderCompletion>;
  completeStreaming(
    request: ChatCompletionRequestInput,
    options?: OptimizerRequestOptions,
  ): Promise<ProviderCompletion>;
}

function safeModel(model: string): boolean {
  return (
    (SAFE_MODEL_ID.test(model) ||
      /^\w[\w.-]*(?:\/\w[\w.-]*)+$/u.test(model)) &&
    !model.includes("..")
  );
}

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | null {
  return env[name]?.trim() || null;
}

function parseModelList(raw: string | null): {
  models: string[] | null;
  invalid: boolean;
} {
  if (!raw) return { models: null, invalid: false };
  const models = [
    ...new Set(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  return {
    models: models.filter(safeModel),
    invalid: models.some((model) => !safeModel(model)),
  };
}

export function optimizerProviderStatusesFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): OptimizerProviderStatus[] {
  const campusDefaultRaw = environmentValue(env, "PROMPTLAB_CAMPUS_MODEL");
  const campusDefault =
    campusDefaultRaw && safeModel(campusDefaultRaw) ? campusDefaultRaw : null;
  const campusModels = parseModelList(
    environmentValue(env, "PROMPTLAB_CAMPUS_MODELS"),
  );
  const campusConfigurationError =
    campusDefaultRaw && !campusDefault
      ? "INVALID_DEFAULT_MODEL"
      : campusModels.invalid
        ? "INVALID_MODEL_ALLOW_LIST"
        : campusDefault &&
            campusModels.models &&
            !campusModels.models.includes(campusDefault)
          ? "DEFAULT_MODEL_NOT_ALLOWED"
          : null;
  const statuses: OptimizerProviderStatus[] = [
    {
      provider: "vllm_local",
      keyConfigured: Boolean(environmentValue(env, "PROMPTLAB_VLLM_BASE_URL")),
      defaultModel: safeDefaultModel(env, "PROMPTLAB_VLLM_MODEL"),
      models:
        parseModelList(environmentValue(env, "PROMPTLAB_VLLM_MODELS")).models ??
        (safeDefaultModel(env, "PROMPTLAB_VLLM_MODEL")
          ? [safeDefaultModel(env, "PROMPTLAB_VLLM_MODEL") as string]
          : []),
      configurationError: safeDefaultModel(env, "PROMPTLAB_VLLM_MODEL")
        ? null
        : "INVALID_DEFAULT_MODEL",
    },
    {
      provider: "campus_gateway",
      keyConfigured: Boolean(environmentValue(env, "PROMPTLAB_CAMPUS_API_KEY")),
      defaultModel: campusDefault,
      models: campusModels.models ?? (campusDefault ? [campusDefault] : []),
      configurationError: campusConfigurationError,
    },
  ];
  for (const provider of API_MODEL_PROVIDER_IDS) {
    const status = apiModelProviderStatusFromEnvironment(provider, env);
    statuses.push({
      provider,
      keyConfigured: status.keyConfigured,
      defaultModel: status.defaultModel,
      models: status.modelIds,
      configurationError: status.configurationError,
    });
  }
  const claudeCli = claudeCliStatusFromEnvironment(env);
  statuses.push({
    provider: "claude_cli",
    keyConfigured: claudeCli.keyConfigured,
    defaultModel: claudeCli.defaultModel,
    models: claudeCli.modelIds,
    configurationError: claudeCli.configurationError,
  });
  return statuses;
}

/** The server environment variable that holds the provider credential. */
export function optimizerCredentialEnvironmentName(
  provider: OptimizerProviderId,
): string {
  if (provider === "campus_gateway") return "PROMPTLAB_CAMPUS_API_KEY";
  if (provider === "vllm_local") return "PROMPTLAB_VLLM_API_KEY";
  if (provider === "claude_cli") return CLAUDE_CLI_ENVIRONMENT_NAMES.token;
  return `PROMPTLAB_${provider.replace("_api", "").toUpperCase()}_API_KEY`;
}

/** The server environment variable that holds the provider model allow-list. */
export function optimizerModelsEnvironmentName(
  provider: OptimizerProviderId,
): string {
  if (provider === "campus_gateway") return "PROMPTLAB_CAMPUS_MODELS";
  if (provider === "vllm_local") return "PROMPTLAB_VLLM_MODELS";
  if (provider === "claude_cli") return CLAUDE_CLI_ENVIRONMENT_NAMES.models;
  return `PROMPTLAB_${provider.replace("_api", "").toUpperCase()}_MODELS`;
}

export function optimizerCredentialFingerprintFromEnvironment(
  provider: OptimizerProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (provider === "vllm_local") {
    const endpoint = environmentValue(env, "PROMPTLAB_VLLM_BASE_URL");
    const key = environmentValue(env, "PROMPTLAB_VLLM_API_KEY") ?? "no-auth";
    return endpoint ? campusCredentialFingerprint(`${endpoint}|${key}`) : null;
  }
  if (provider === "claude_cli") {
    const credential = claudeCliCredentialFromEnvironment(env);
    if (credential?.kind === "config_directory") {
      return claudeCliLoginFingerprint(credential.path);
    }
  }
  const apiKey = environmentValue(
    env,
    optimizerCredentialEnvironmentName(provider),
  );
  return apiKey ? campusCredentialFingerprint(apiKey) : null;
}

export function optimizerCredentialFingerprintFromSnapshot(
  snapshot: unknown,
): string | null {
  if (
    typeof snapshot !== "object" ||
    snapshot === null ||
    Array.isArray(snapshot)
  ) {
    return null;
  }
  const record = snapshot as Record<string, unknown>;
  const verification =
    typeof record.optimizerVerification === "object" &&
    record.optimizerVerification !== null &&
    !Array.isArray(record.optimizerVerification)
      ? (record.optimizerVerification as Record<string, unknown>)
      : typeof record.verification === "object" &&
          record.verification !== null &&
          !Array.isArray(record.verification)
        ? (record.verification as Record<string, unknown>)
        : null;
  if (
    verification &&
    typeof verification.credentialFingerprint === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(verification.credentialFingerprint)
  )
    return verification.credentialFingerprint;
  return campusCredentialFingerprintFromSnapshot(snapshot);
}

export function optimizerModelIsConfigured(
  provider: OptimizerProviderId,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!safeModel(model)) return false;
  if (provider === "vllm_local") {
    const baseUrl = environmentValue(env, "PROMPTLAB_VLLM_BASE_URL");
    if (!baseUrl || !/^https?:\/\//u.test(baseUrl)) return false;
    const models = parseModelList(environmentValue(env, "PROMPTLAB_VLLM_MODELS"));
    const configuredDefault = safeDefaultModel(env, "PROMPTLAB_VLLM_MODEL");
    return models.models
      ? models.models.includes(model)
      : model === configuredDefault;
  }
  const status = optimizerProviderStatusesFromEnvironment(env).find(
    (item) => item.provider === provider,
  );
  if (!status?.keyConfigured || status.configurationError) return false;

  // A default is presented as the initial choice, not as a provider-side
  // restriction. Only the explicit *_MODELS setting acts as an allow-list.
  const allowedModels =
    provider === "campus_gateway"
      ? parseModelList(environmentValue(env, "PROMPTLAB_CAMPUS_MODELS")).models
      : provider === "claude_cli"
        ? claudeCliStatusFromEnvironment(env).allowedModels
        : apiModelProviderStatusFromEnvironment(provider, env).allowedModels;
  return allowedModels === null || allowedModels.includes(model);
}

export function optimizerChatProviderFromEnvironment(
  provider: OptimizerProviderId,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly disableThinking?: boolean } = {},
): OptimizerChatProvider | null {
  if (!optimizerModelIsConfigured(provider, model, env)) return null;
  if (provider === "vllm_local") {
    const status = apiModelProviderStatusFromEnvironment("vllm_local", env);
    const api = new ApiModelProvider(
      "vllm_local",
      environmentValue(env, "PROMPTLAB_VLLM_API_KEY") ?? "",
      {
        allowedModels: status.allowedModels,
        ...(environmentValue(env, "PROMPTLAB_VLLM_BASE_URL")
          ? { baseUrl: environmentValue(env, "PROMPTLAB_VLLM_BASE_URL")! }
          : {}),
        limits: {
          contextWindowTokens: numberSetting(env, "PROMPTLAB_VLLM_CONTEXT_WINDOW_TOKENS", 8192),
          maxInputTokens: numberSetting(env, "PROMPTLAB_VLLM_INPUT_TOKEN_BUDGET", 6144),
          maxOutputTokens: numberSetting(env, "PROMPTLAB_VLLM_OUTPUT_TOKEN_BUDGET", 1536),
          reserveTokens: numberSetting(env, "PROMPTLAB_VLLM_RESERVE_TOKENS", 512),
        },
      },
    );
    return {
      provider,
      complete: (request, requestOptions = {}) => api.complete(request, requestOptions),
      completeStreaming: (request, requestOptions = {}) => api.completeStreaming(request, requestOptions),
    };
  }
  if (provider === "campus_gateway") {
    const apiKey = environmentValue(env, "PROMPTLAB_CAMPUS_API_KEY");
    if (!apiKey) return null;
    const admissionDirectory = campusAdmissionDirectoryFromEnvironment(env);
    const campus = new CampusChatProvider({
      apiKey,
      timeoutMs: campusOptimizerTimeoutMsFromEnvironment(env),
      limits: campusProviderLimitsFromEnvironment(env),
      ...(options.disableThinking !== undefined
        ? { disableThinking: options.disableThinking }
        : {}),
      ...(admissionDirectory ? { admissionDirectory } : {}),
    });
    return {
      provider,
      complete: (request, requestOptions = {}) =>
        campus.complete(request, requestOptions),
      completeStreaming: (request, requestOptions = {}) =>
        campus.completeStreaming(request, requestOptions),
    };
  }
  if (provider === "claude_cli") {
    const cli = claudeCliProviderFromEnvironment(env);
    if (!cli) return null;
    return {
      provider,
      complete: (request, requestOptions = {}) =>
        cli.complete(request, requestOptions),
      completeStreaming: (request, requestOptions = {}) =>
        cli.completeStreaming(request, requestOptions),
    };
  }
  const apiProviderId = OptimizerProviderIdSchema.parse(
    provider,
  ) as ApiModelProviderId;
  const status = apiModelProviderStatusFromEnvironment(apiProviderId, env);
  const apiKey = environmentValue(env, status.apiKeyEnvName);
  if (!apiKey) return null;
  const api = new ApiModelProvider(apiProviderId, apiKey, {
    allowedModels: status.allowedModels,
  });
  return {
    provider,
    complete: (request, requestOptions = {}) =>
      api.complete(request, requestOptions),
    completeStreaming: (request, requestOptions = {}) =>
      api.completeStreaming(request, requestOptions),
  };
}

export function isApiModelOptimizerProvider(
  provider: OptimizerProviderId,
): provider is ApiModelProviderId {
  return (API_MODEL_PROVIDER_IDS as readonly string[]).includes(provider);
}
