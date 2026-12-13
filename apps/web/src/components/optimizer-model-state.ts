export const OPTIMIZER_PROVIDER_IDS = [
  "campus_gateway",
  "vllm_local",
  "openai_api",
  "anthropic_api",
  "gemini_api",
  "deepseek_api",
  "claude_cli",
] as const;

export type OptimizerProviderId = (typeof OPTIMIZER_PROVIDER_IDS)[number];

export interface OptimizerSelection {
  provider: OptimizerProviderId;
  model: string;
}

export interface OptimizerProviderOption {
  provider: OptimizerProviderId;
  label: string;
  configured: boolean;
  models: string[];
  defaultModel: string | null;
  modelListConfigured?: boolean;
}

export interface OptimizerConnection {
  id: string;
  provider: OptimizerProviderId;
  requestedModel: string;
  connectionStatus: string;
  checkedAt?: string | null;
}

export interface OptimizerSettingsSnapshot {
  selection: OptimizerSelection;
  providers: OptimizerProviderOption[];
  connection: OptimizerConnection | null;
}

const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const PROVIDER_LABELS: Record<OptimizerProviderId, string> = {
  campus_gateway: "Gateway kampus",
  vllm_local: "Senopati",
  openai_api: "OpenAI API",
  anthropic_api: "Anthropic API",
  gemini_api: "Gemini API",
  deepseek_api: "DeepSeek API",
  claude_cli: "Claude Code",
};

export function optimizerProviderLabel(provider: OptimizerProviderId): string {
  return PROVIDER_LABELS[provider];
}

export function isOptimizerProviderId(
  value: unknown,
): value is OptimizerProviderId {
  return (
    typeof value === "string" &&
    (OPTIMIZER_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function isSafeOptimizerModelId(value: string): boolean {
  return (
    value.length <= 200 &&
    (SAFE_MODEL_ID.test(value) ||
      /^\w[\w.-]*(?:\/\w[\w.-]*)+$/u.test(value)) &&
    !value.includes("..")
  );
}

export function optimizerProviderHasModelList(
  provider: OptimizerProviderOption,
): boolean {
  if (provider.modelListConfigured !== undefined) {
    return provider.modelListConfigured;
  }
  return (
    provider.models.length > 1 ||
    (provider.models.length === 1 &&
      provider.models[0] !== provider.defaultModel)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProviderOption(value: unknown): OptimizerProviderOption | null {
  if (!isRecord(value) || !isOptimizerProviderId(value.provider)) return null;
  const models = Array.isArray(value.models)
    ? value.models.filter(
        (model): model is string =>
          typeof model === "string" && isSafeOptimizerModelId(model),
      )
    : [];
  return {
    provider: value.provider,
    label: optimizerProviderLabel(value.provider),
    configured: value.configured === true,
    models: [...new Set(models)],
    defaultModel:
      typeof value.defaultModel === "string" &&
      isSafeOptimizerModelId(value.defaultModel)
        ? value.defaultModel
        : null,
    ...(typeof value.modelListConfigured === "boolean"
      ? { modelListConfigured: value.modelListConfigured }
      : {}),
  };
}

export function parseOptimizerSettings(
  value: unknown,
): OptimizerSettingsSnapshot {
  if (!isRecord(value) || !isRecord(value.selection)) {
    throw new Error("Pengaturan model optimasi tidak dapat dibaca.");
  }
  if (
    !isOptimizerProviderId(value.selection.provider) ||
    typeof value.selection.model !== "string" ||
    (value.selection.model.length > 0 &&
      !isSafeOptimizerModelId(value.selection.model))
  ) {
    throw new Error("Pilihan model optimasi tidak valid.");
  }
  const providers = Array.isArray(value.providers)
    ? value.providers
        .map(parseProviderOption)
        .filter(
          (provider): provider is OptimizerProviderOption => provider !== null,
        )
    : [];
  let connection: OptimizerConnection | null = null;
  if (isRecord(value.connection)) {
    if (
      typeof value.connection.id === "string" &&
      isOptimizerProviderId(value.connection.provider) &&
      typeof value.connection.requestedModel === "string" &&
      typeof value.connection.connectionStatus === "string"
    ) {
      connection = {
        id: value.connection.id,
        provider: value.connection.provider,
        requestedModel: value.connection.requestedModel,
        connectionStatus: value.connection.connectionStatus,
        checkedAt:
          typeof value.connection.checkedAt === "string"
            ? value.connection.checkedAt
            : null,
      };
    }
  }
  return {
    selection: {
      provider: value.selection.provider,
      model: value.selection.model,
    },
    providers,
    connection,
  };
}

export function optimizerSelectionValue(selection: OptimizerSelection): string {
  return JSON.stringify([selection.provider, selection.model]);
}

export function parseOptimizerSelectionValue(
  value: string,
): OptimizerSelection | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      isOptimizerProviderId(parsed[0]) &&
      typeof parsed[1] === "string" &&
      isSafeOptimizerModelId(parsed[1])
    ) {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}
