import {
  ApiModelProviderError,
  createVllmTarget,
  vllmTargetModels,
  vllmTargetVerificationMatches,
  claudeCliProviderFromEnvironment,
  claudeCliTargetModels,
  claudeCliTargetVerificationMatches,
  type ClaudeCliProvider,
} from "@promptlab/providers";
import {
  CodexProviderError,
  type CodexUsageObservation,
} from "@promptlab/providers/codex";

/**
 * Claude Code as the main (target) model. Errors are raised as
 * CodexProviderError with the matching target codes, so every run path that
 * already handles target failures treats both providers the same way.
 */
export interface ClaudeTargetSession {
  readonly kind: "claude_cli";
  readonly provider: ClaudeCliProvider;
  close(): Promise<void>;
}

export interface TargetTurnResult {
  text: string;
  turnId: string;
  responseModel: string;
  usage: CodexUsageObservation | null;
}

export function isClaudeTargetSession(
  value: unknown,
): value is ClaudeTargetSession {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "claude_cli"
  );
}

export function claudeTargetError(error: unknown): unknown {
  if (!(error instanceof ApiModelProviderError)) return error;
  switch (error.code) {
    case "REQUEST_TIMEOUT":
      return new CodexProviderError(
        "codex_turn_timeout",
        "Claude Code did not finish the target turn in time.",
        true,
      );
    case "REQUEST_ABORTED":
      return new CodexProviderError(
        "codex_turn_interrupted",
        "The Claude Code target turn was canceled.",
        true,
      );
    case "MODEL_NOT_ALLOWED":
      return new CodexProviderError(
        "codex_model_unavailable",
        "The selected Claude model is not allowed on this server.",
      );
    case "PROVIDER_CONFIGURATION_INVALID":
      return new CodexProviderError(
        "codex_not_logged_in",
        "Claude Code is not signed in or not configured.",
      );
    case "HTTP_ERROR":
      return error.responseStatus === 401 || error.responseStatus === 403
        ? new CodexProviderError(
            "codex_not_logged_in",
            "Claude Code rejected the signed-in account.",
          )
        : new CodexProviderError(
            "codex_turn_failed",
            "Claude Code reported an API error.",
          );
    case "RESPONSE_INVALID":
    case "RESPONSE_TOO_LARGE":
      return new CodexProviderError(
        "codex_output_invalid",
        "Claude Code returned an unusable answer.",
      );
    case "NETWORK_ERROR":
      return new CodexProviderError(
        "codex_turn_failed",
        "Claude Code stopped before returning an answer.",
        true,
      );
    default:
      return new CodexProviderError(
        "codex_turn_failed",
        "Claude Code could not run the target turn.",
      );
  }
}

/** Opens a Claude target after re-checking the stored verification. */
export function openClaudeTarget(
  snapshot: unknown,
  requestedModel: string,
): {
  session: ClaudeTargetSession;
  models: ReturnType<typeof claudeCliTargetModels>;
} {
  if (!claudeCliTargetVerificationMatches(snapshot, requestedModel)) {
    throw new CodexProviderError(
      "codex_policy_unverified",
      "Persisted Claude Code verification does not match the requested run.",
    );
  }
  const provider = claudeCliProviderFromEnvironment();
  if (!provider) {
    throw new CodexProviderError(
      "codex_not_logged_in",
      "Claude Code is not signed in or not configured.",
    );
  }
  return {
    session: { kind: "claude_cli", provider, close: async () => {} },
    models: claudeCliTargetModels(),
  };
}

interface VllmSession {
  kind: "vllm_local";
  provider: NonNullable<ReturnType<typeof createVllmTarget>>;
  close(): Promise<void>;
}
export type ChatTargetSession = ClaudeTargetSession | VllmSession;
export function isChatTargetSession(
  session: unknown,
): session is ChatTargetSession {
  return (
    isClaudeTargetSession(session) ||
    (session as { kind?: string } | null)?.kind === "vllm_local"
  );
}
export function openChatTarget(
  provider: "vllm_local" | "claude_cli",
  snapshot: unknown,
  model: string,
) {
  if (provider === "claude_cli") return openClaudeTarget(snapshot, model);
  if (!vllmTargetVerificationMatches(snapshot, model))
    throw new CodexProviderError(
      "codex_policy_unverified",
      "Verifikasi Senopati tidak cocok.",
    );
  const client = createVllmTarget(model);
  if (!client)
    throw new CodexProviderError(
      "codex_model_unavailable",
      "Senopati tidak tersedia.",
    );
  const session: VllmSession = {
    kind: "vllm_local",
    provider: client,
    close: async () => {},
  };
  return {
    session,
    models: vllmTargetModels().filter((item) => item.id === model),
  };
}
export async function executeChatTargetTurn(
  session: ChatTargetSession,
  input: {
    requestedModel: string;
    reasoningEffort?: string;
    text: string;
    beforeGeneration?: () => Promise<void>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<TargetTurnResult> {
  try {
    const completion = await session.provider.runTarget(
      {
        model: input.requestedModel,
        reasoningEffort: input.reasoningEffort ?? null,
        text: input.text,
        ...(input.timeoutMs !== undefined
          ? { timeoutMs: input.timeoutMs }
          : {}),
      },
      {
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.beforeGeneration
          ? { beforeRequest: input.beforeGeneration }
          : {}),
      },
    );
    const metric = (value: { status: string; value: number | null }) =>
      value.status === "reported" && typeof value.value === "number"
        ? value.value
        : undefined;
    const usage: CodexUsageObservation = { source: session.kind };
    const inputTokens = metric(completion.usage.inputTokens);
    const outputTokens = metric(completion.usage.outputTokens);
    const cacheRead = metric(completion.usage.cacheReadTokens);
    const cacheWrite = metric(completion.usage.cacheWriteTokens);
    if (inputTokens !== undefined) usage.inputTokens = inputTokens;
    if (outputTokens !== undefined) usage.outputTokens = outputTokens;
    if (cacheRead !== undefined) usage.cachedInputTokens = cacheRead;
    if (cacheWrite !== undefined) usage.cacheWriteInputTokens = cacheWrite;
    if (inputTokens !== undefined && outputTokens !== undefined) {
      usage.totalTokens = inputTokens + outputTokens;
    }
    return {
      text: completion.text,
      turnId:
        completion.responseId ??
        `${session.kind === "claude_cli" ? "claude" : "senopati"}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      responseModel: completion.responseModel ?? input.requestedModel,
      usage: Object.keys(usage).length > 1 ? usage : null,
    };
  } catch (error) {
    if (session.kind === "vllm_local") {
      if (
        error instanceof ApiModelProviderError &&
        error.code === "REQUEST_ABORTED" &&
        input.signal?.aborted
      )
        throw new CodexProviderError(
          "codex_turn_interrupted",
          "Permintaan Senopati dibatalkan.",
          true,
        );
      if (
        error instanceof ApiModelProviderError &&
        (error.code === "REQUEST_TIMEOUT" || error.code === "REQUEST_ABORTED")
      )
        throw new CodexProviderError(
          "codex_turn_timeout",
          "Waktu respons Senopati habis.",
          true,
        );
      if (!(error instanceof ApiModelProviderError)) throw error;
      throw new CodexProviderError(
        "codex_turn_failed",
        "Senopati gagal menjawab.",
      );
    }
    throw claudeTargetError(error);
  }
}

export const executeClaudeTargetTurn = executeChatTargetTurn;
