import { apiModelProviderStatusFromEnvironment } from "./api-model-provider.ts";
import {
  optimizerChatProviderFromEnvironment,
  optimizerCredentialFingerprintFromEnvironment,
} from "./optimizer-provider.ts";

const version = "vllm-target-v1";

export function vllmTargetModels(env: NodeJS.ProcessEnv = process.env) {
  const status = apiModelProviderStatusFromEnvironment("vllm_local", env);
  if (!status.keyConfigured || status.configurationError) return [];
  return status.modelIds.map((id, index) => ({
    id,
    displayName:
      status.modelIds.length === 1 ? "Senopati" : "Senopati " + (index + 1),
    defaultReasoningEffort: "none",
    supportedReasoningEfforts: ["none", "thinking"],
    inputModalities: ["text"],
  }));
}

export function vllmTargetVerificationMatches(
  snapshot: unknown,
  requestedModel: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const receipt = (
    snapshot as { verification?: Record<string, unknown> } | null
  )?.verification;
  const fingerprint = optimizerCredentialFingerprintFromEnvironment(
    "vllm_local",
    env,
  );
  return Boolean(
    fingerprint &&
    receipt?.version === version &&
    receipt.status === "verified" &&
    receipt.provider === "vllm_local" &&
    receipt.role === "target" &&
    receipt.requestedModel === requestedModel &&
    receipt.credentialFingerprint === fingerprint &&
    vllmTargetModels(env).some((m) => m.id === requestedModel),
  );
}

// Bind the model, credentials and output budget once for the entire turn.
export function createVllmTarget(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!vllmTargetModels(env).some((m) => m.id === model)) return null;
  const client = optimizerChatProviderFromEnvironment("vllm_local", model, env);
  const credentialFingerprint = optimizerCredentialFingerprintFromEnvironment(
    "vllm_local",
    env,
  );
  if (!client || !credentialFingerprint) return null;
  const budget = Number(env.PROMPTLAB_VLLM_OUTPUT_TOKEN_BUDGET?.trim() || 1536);
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 8000) return null;
  const complete = (
    text: string,
    maxOutputTokens: number,
    options: Parameters<typeof client.complete>[1],
    enableThinking = false,
  ) =>
    client.complete(
      {
        purpose: "target",
        enableThinking,
        model,
        messages: [{ role: "user", content: text }],
        maxOutputTokens,
      },
      options,
    );
  return {
    async verify(signal: AbortSignal) {
      const result = await complete(
        "Reply with only the word READY.",
        Math.min(32, budget),
        { signal },
      );
      if (result.text.trim() !== "READY")
        throw new Error("Unexpected target response");
      const checkedAt = new Date();
      return {
        checkedAt,
        responseModel: result.responseModel,
        snapshot: {
          verification: {
            version,
            provider: "vllm_local",
            role: "target",
            status: "verified",
            requestedModel: model,
            responseModel: result.responseModel,
            checkedAt: checkedAt.toISOString(),
            credentialFingerprint,
          },
        },
      };
    },
    runTarget(
      input: {
        model: string;
        text: string;
        timeoutMs?: number;
        reasoningEffort?: string | null;
      },
      options: { signal?: AbortSignal; beforeRequest?: () => Promise<void> },
    ) {
      if (
        input.model !== model ||
        (input.reasoningEffort &&
          !["none", "thinking"].includes(input.reasoningEffort))
      )
        throw new Error("Invalid Senopati selection");
      const timeout = input.timeoutMs
        ? AbortSignal.timeout(input.timeoutMs)
        : undefined;
      const signal =
        timeout && options.signal
          ? AbortSignal.any([options.signal, timeout])
          : (timeout ?? options.signal);
      return complete(
        input.text,
        budget,
        {
          ...options,
          ...(signal ? { signal } : {}),
        },
        input.reasoningEffort === "thinking",
      );
    },
  };
}
