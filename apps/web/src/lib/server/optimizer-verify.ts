import type { OptimizerProviderId } from "@promptlab/contracts";
import type { Database } from "@promptlab/db";
import {
  campusVerificationMatchesConfiguration,
  createCampusVerificationSnapshot,
} from "@promptlab/providers/campus-verification";
import {
  optimizerChatProviderFromEnvironment,
  optimizerCredentialFingerprintFromEnvironment,
  optimizerModelIsConfigured,
} from "@promptlab/providers";

import { saveOptimizerConnection } from "@/lib/server/optimizer-settings";

export const OPTIMIZER_ENDPOINT_LABELS: Readonly<
  Record<OptimizerProviderId, string>
> = {
  campus_gateway: "Campus Gateway",
  vllm_local: "Senopati",
  openai_api: "OpenAI API",
  anthropic_api: "Anthropic API",
  gemini_api: "Google Gemini API",
  deepseek_api: "DeepSeek API",
  claude_cli: "Claude Code CLI",
};

export type OptimizerVerifyOutcome =
  | { ok: true; checkedAt: Date; responseModel: string | null }
  | {
      ok: false;
      checkedAt: Date;
      reason: "not_configured" | "missing_credentials" | "request_failed";
    };

/**
 * Sends one tiny request to the optimizer and stores the verification for
 * the project. Thinking stays off because only connectivity is checked.
 */
export async function verifyOptimizerConnectionNow(
  db: Database,
  projectId: string,
  provider: OptimizerProviderId,
  model: string,
): Promise<OptimizerVerifyOutcome> {
  if (!optimizerModelIsConfigured(provider, model))
    return { ok: false, checkedAt: new Date(), reason: "not_configured" };
  const fingerprint = optimizerCredentialFingerprintFromEnvironment(provider);
  if (!fingerprint)
    return { ok: false, checkedAt: new Date(), reason: "missing_credentials" };
  const client = optimizerChatProviderFromEnvironment(
    provider,
    model,
    process.env,
    { disableThinking: true },
  );
  if (!client)
    return { ok: false, checkedAt: new Date(), reason: "not_configured" };
  try {
    const completion = await client.complete(
      {
        model,
        purpose: "optimizer",
        maxOutputTokens: 8,
        messages: [{ role: "user", content: "Balas dengan OK." }],
      },
      { signal: AbortSignal.timeout(20_000) },
    );
    const checkedAt = new Date();
    const responseModel = completion.responseModel;
    const capabilitySnapshot =
      provider === "campus_gateway"
        ? (createCampusVerificationSnapshot(completion, {
            apiKey: process.env.PROMPTLAB_CAMPUS_API_KEY!.trim(),
            checkedAt: checkedAt.toISOString(),
          }) as unknown as Record<string, unknown>)
        : {
            optimizerVerification: {
              provider,
              status: "verified",
              credentialFingerprint: fingerprint,
              requestedModel: model,
              responseModel,
              checkedAt: checkedAt.toISOString(),
              endpointLabel: OPTIMIZER_ENDPOINT_LABELS[provider],
            },
          };
    await saveOptimizerConnection(db, projectId, {
      provider,
      model,
      responseModel,
      status: "verified",
      checkedAt,
      credentialFingerprint: fingerprint,
      verificationStatus: "verified",
      endpointLabel: OPTIMIZER_ENDPOINT_LABELS[provider],
      capabilitySnapshot,
    });
    return { ok: true, checkedAt, responseModel };
  } catch {
    const checkedAt = new Date();
    try {
      await saveOptimizerConnection(db, projectId, {
        provider,
        model,
        responseModel: null,
        status: "configured_unverified",
        checkedAt,
        credentialFingerprint: fingerprint,
        verificationStatus: "failed",
        endpointLabel: OPTIMIZER_ENDPOINT_LABELS[provider],
      });
    } catch {
      // The outcome below stays accurate if saving diagnostics also fails.
    }
    return { ok: false, checkedAt, reason: "request_failed" };
  }
}

/**
 * True when the stored verification still matches the server configuration
 * (endpoint, credential and model). A stored "verified" status alone is not
 * enough, because the gateway address or key can change after verification.
 */
export function optimizerVerificationIsCurrent(
  provider: OptimizerProviderId,
  model: string,
  snapshot: unknown,
): boolean {
  if (provider === "campus_gateway") {
    const apiKey = process.env.PROMPTLAB_CAMPUS_API_KEY?.trim();
    return Boolean(
      apiKey &&
      campusVerificationMatchesConfiguration(snapshot, {
        apiKey,
        requestedModel: model,
      }),
    );
  }
  const fingerprint = optimizerCredentialFingerprintFromEnvironment(provider);
  const record =
    typeof snapshot === "object" &&
    snapshot !== null &&
    !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>)
      : null;
  const verification =
    typeof record?.optimizerVerification === "object" &&
    record.optimizerVerification !== null
      ? (record.optimizerVerification as Record<string, unknown>)
      : null;
  return Boolean(
    fingerprint &&
    verification?.status === "verified" &&
    verification.provider === provider &&
    verification.requestedModel === model &&
    verification.credentialFingerprint === fingerprint,
  );
}
