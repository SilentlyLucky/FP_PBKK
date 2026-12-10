import {
  CLAUDE_CLI_EFFORT_LEVELS,
  claudeCliStatusFromEnvironment,
} from "./claude-cli-provider.ts";
import { optimizerCredentialFingerprintFromEnvironment } from "./optimizer-provider.ts";

/** One Claude model as the main (target) model catalog describes it. */
export interface ClaudeCliTargetModel {
  readonly id: string;
  readonly displayName: string;
  readonly defaultReasoningEffort: string;
  readonly supportedReasoningEfforts: string[];
  readonly inputModalities: string[];
}

export const CLAUDE_CLI_TARGET_DEFAULT_EFFORT = "medium";
export const CLAUDE_CLI_TARGET_VERIFICATION_VERSION = "claude-cli-target-v1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayName(model: string): string {
  const words = model
    .replace(/^claude[-_]/iu, "")
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((word) =>
      /^\d/u.test(word) ? word : word[0]!.toUpperCase() + word.slice(1),
    );
  return `Claude ${words.join(" ")}`.trim();
}

/** The models the server allows for Claude Code, in configured order. */
export function claudeCliTargetModels(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeCliTargetModel[] {
  const status = claudeCliStatusFromEnvironment(env);
  if (status.configurationError) return [];
  return status.modelIds.map((id) => ({
    id,
    displayName: displayName(id),
    defaultReasoningEffort: CLAUDE_CLI_TARGET_DEFAULT_EFFORT,
    supportedReasoningEfforts: [...CLAUDE_CLI_EFFORT_LEVELS],
    inputModalities: ["text"],
  }));
}

/** Snapshot stored on the project's `claude_cli` target connection. */
export function claudeCliTargetVerificationSnapshot(input: {
  readonly requestedModel: string;
  readonly responseModel: string | null;
  readonly credentialFingerprint: string;
  readonly checkedAt: string;
  readonly reasoningEffort: string | null;
}): Record<string, unknown> {
  return {
    verification: {
      status: "verified",
      version: CLAUDE_CLI_TARGET_VERIFICATION_VERSION,
      provider: "claude_cli",
      role: "target",
      requestedModel: input.requestedModel,
      responseModel: input.responseModel,
      reasoningEffort: input.reasoningEffort,
      credentialFingerprint: input.credentialFingerprint,
      checkedAt: input.checkedAt,
    },
  };
}

/**
 * A target receipt authorizes runs only while it names this model and the
 * Claude login (or token) that is signed in right now.
 */
export function claudeCliTargetVerificationMatches(
  snapshot: unknown,
  requestedModel: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isRecord(snapshot) || !isRecord(snapshot.verification)) return false;
  const receipt = snapshot.verification;
  const fingerprint = optimizerCredentialFingerprintFromEnvironment(
    "claude_cli",
    env,
  );
  return Boolean(
    fingerprint &&
    receipt.status === "verified" &&
    receipt.version === CLAUDE_CLI_TARGET_VERIFICATION_VERSION &&
    receipt.provider === "claude_cli" &&
    receipt.role === "target" &&
    receipt.requestedModel === requestedModel &&
    receipt.credentialFingerprint === fingerprint &&
    claudeCliTargetModels(env).some((model) => model.id === requestedModel),
  );
}
