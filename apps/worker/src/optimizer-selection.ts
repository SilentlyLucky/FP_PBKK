import {
  OptimizerProviderIdSchema,
  type OptimizerProviderId,
} from "@promptlab/contracts";
import { z } from "zod";

export const FrozenOptimizerSelectionSchema = z.strictObject({
  provider: OptimizerProviderIdSchema,
  model: z.string().trim().min(1).max(200),
  connectionId: z.uuid(),
  credentialFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});

export type FrozenOptimizerSelection = {
  provider: OptimizerProviderId;
  model: string;
  connectionId: string | null;
  credentialFingerprint: string | null;
};

export function resolveFrozenOptimizerSelection(input: {
  configSnapshot: Record<string, unknown>;
  runProvider: string;
  runRequestedModel: string;
  providerConnectionId: string | null;
  workspaceChat: boolean;
  needsSecondaryOptimizer: boolean;
}): FrozenOptimizerSelection | null {
  const parsed = FrozenOptimizerSelectionSchema.safeParse(
    input.configSnapshot.optimizerSelection,
  );
  if (Object.hasOwn(input.configSnapshot, "optimizerSelection")) {
    // An explicit snapshot is authoritative, even when it is malformed. Do not
    // reinterpret corrupted or newer-format data as a legacy Campus run.
    return parsed.success ? parsed.data : null;
  }

  // Legacy Workspace chat froze its model on the run itself and always used
  // Campus. Never resolve it from the current project default. Only recognize
  // run providers that existed in the legacy execution path.
  if (input.workspaceChat && input.runProvider === "campus_gateway") {
    return {
      provider: "campus_gateway",
      model: input.runRequestedModel,
      connectionId: input.providerConnectionId,
      credentialFingerprint: null,
    };
  }

  // Older optimization/file-draft runs persisted optimizerModel. If it is
  // missing, fail closed instead of reading a mutable project default.
  if (
    input.needsSecondaryOptimizer &&
    (input.runProvider === "campus_gateway" ||
      input.runProvider === "codex_app_server") &&
    typeof input.configSnapshot.optimizerModel === "string" &&
    input.configSnapshot.optimizerModel.trim().length > 0
  ) {
    return {
      provider: "campus_gateway",
      model: input.configSnapshot.optimizerModel,
      connectionId: null,
      credentialFingerprint: null,
    };
  }
  return null;
}

export function frozenOptimizerConnectionMatches(input: {
  selection: FrozenOptimizerSelection;
  connection: {
    id: string;
    provider: string;
    requestedModel: string | null;
  } | null;
  currentCredentialFingerprint: string | null;
}): boolean {
  const { selection, connection } = input;
  return Boolean(
    connection &&
    connection.provider === selection.provider &&
    connection.requestedModel === selection.model &&
    (!selection.connectionId || connection.id === selection.connectionId) &&
    (!selection.credentialFingerprint ||
      selection.credentialFingerprint === input.currentCredentialFingerprint),
  );
}
