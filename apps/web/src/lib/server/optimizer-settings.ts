import {
  OptimizerSelectionSchema,
  type OptimizerProviderId,
} from "@promptlab/contracts";
import { and, eq } from "drizzle-orm";
import { schema, type Database } from "@promptlab/db";
import { campusCredentialFingerprint } from "@promptlab/providers/campus-verification";
import {
  optimizerCredentialEnvironmentName,
  optimizerCredentialFingerprintFromEnvironment,
  optimizerCredentialFingerprintFromSnapshot,
  optimizerModelIsConfigured,
  optimizerModelsEnvironmentName,
  optimizerProviderStatusesFromEnvironment,
} from "@promptlab/providers";

// PromptLab runs only on Senopati (vLLM). Older projects may still store a
// different optimizer provider. They are treated as Senopati.
const SENOPATI: OptimizerProviderId = "vllm_local";
const SENOPATI_LABEL = "Senopati";

function modelListConfigured(provider: OptimizerProviderId): boolean {
  return Boolean(process.env[optimizerModelsEnvironmentName(provider)]?.trim());
}

export function optimizerConnectionIsCurrent(input: {
  provider: OptimizerProviderId;
  model: string;
  requestedModel: string | null;
  connectionStatus: string;
  capabilitySnapshot: unknown;
}): boolean {
  const currentFingerprint = optimizerCredentialFingerprintFromEnvironment(
    input.provider,
  );
  return Boolean(
    input.connectionStatus === "verified" &&
    input.requestedModel === input.model &&
    optimizerModelIsConfigured(input.provider, input.model) &&
    currentFingerprint &&
    optimizerCredentialFingerprintFromSnapshot(input.capabilitySnapshot) ===
      currentFingerprint,
  );
}

export async function optimizerSettingsPayload(
  db: Database,
  projectId: string,
): Promise<{
  selection: { provider: OptimizerProviderId; model: string };
  providers: Array<{
    provider: OptimizerProviderId;
    label: string;
    configured: boolean;
    modelListConfigured: boolean;
    models: string[];
    defaultModel: string | null;
  }>;
  connection: {
    id: string;
    provider: OptimizerProviderId;
    requestedModel: string | null;
    connectionStatus: string;
    checkedAt: string | null;
  } | null;
} | null> {
  const [project] = await db
    .select({
      optimizerProvider: schema.projects.optimizerProvider,
      optimizerModel: schema.projects.optimizerModel,
    })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);
  if (!project) return null;

  const statuses = optimizerProviderStatusesFromEnvironment();
  const selectedProvider = SENOPATI;
  const selectedProviderStatus = statuses.find(
    (item) => item.provider === selectedProvider,
  );
  const model =
    (project.optimizerProvider === SENOPATI ? project.optimizerModel : null) ??
    selectedProviderStatus?.defaultModel ??
    "";
  const [storedConnection] = await db
    .select({
      id: schema.providerConnections.id,
      provider: schema.providerConnections.provider,
      requestedModel: schema.providerConnections.requestedModel,
      connectionStatus: schema.providerConnections.connectionStatus,
      capabilitySnapshot: schema.providerConnections.capabilitySnapshot,
      checkedAt: schema.providerConnections.checkedAt,
    })
    .from(schema.providerConnections)
    .where(
      and(
        eq(schema.providerConnections.projectId, projectId),
        eq(schema.providerConnections.provider, selectedProvider),
        eq(schema.providerConnections.role, "optimizer"),
      ),
    )
    .limit(1);
  const connection = storedConnection
    ? {
        id: storedConnection.id,
        provider: selectedProvider,
        requestedModel: storedConnection.requestedModel,
        connectionStatus: optimizerConnectionIsCurrent({
          provider: selectedProvider,
          model,
          requestedModel: storedConnection.requestedModel,
          connectionStatus: storedConnection.connectionStatus,
          capabilitySnapshot: storedConnection.capabilitySnapshot,
        })
          ? "verified"
          : storedConnection.connectionStatus === "blocked"
            ? "blocked"
            : "configured_unverified",
        checkedAt:
          storedConnection.checkedAt instanceof Date &&
          Number.isFinite(storedConnection.checkedAt.getTime())
            ? storedConnection.checkedAt.toISOString()
            : null,
      }
    : null;
  return {
    selection: { provider: selectedProvider, model },
    providers: statuses
      .filter((status) => status.provider === SENOPATI)
      .map((status) => ({
        provider: status.provider,
        label: SENOPATI_LABEL,
        configured: status.keyConfigured && !status.configurationError,
        modelListConfigured: modelListConfigured(status.provider),
        models: [...status.models],
        defaultModel: status.defaultModel,
      })),
    connection,
  };
}

export function parseOptimizerSelection(body: unknown): {
  provider: OptimizerProviderId;
  model: string;
} | null {
  const parsed = OptimizerSelectionSchema.safeParse(body);
  if (!parsed.success || parsed.data.provider !== SENOPATI) return null;
  const model = parsed.data.model;
  if (
    !/^\w[\w.-]*(?:\/\w[\w.-]*)+$/u.test(model) ||
    model.includes("..") ||
    !optimizerModelIsConfigured(parsed.data.provider, model)
  ) {
    return null;
  }
  return parsed.data;
}

export async function saveOptimizerConnection(
  db: Database,
  projectId: string,
  values: {
    provider: OptimizerProviderId;
    model: string;
    responseModel: string | null;
    status: "verified" | "configured_unverified";
    checkedAt: Date;
    credentialFingerprint: string;
    verificationStatus: "verified" | "failed";
    endpointLabel: string;
    capabilitySnapshot?: Record<string, unknown>;
  },
): Promise<void> {
  const conditions = and(
    eq(schema.providerConnections.projectId, projectId),
    eq(schema.providerConnections.provider, values.provider),
    eq(schema.providerConnections.role, "optimizer"),
  );
  const connectionValues = {
    provider: values.provider,
    role: "optimizer",
    authKind: "environment_bearer",
    secretRef: null,
    endpointLabel: values.endpointLabel,
    requestedModel: values.model,
    responseModel: values.responseModel,
    connectionStatus: values.status,
    checkedAt: values.checkedAt,
    capabilitySnapshot: values.capabilitySnapshot ?? {
      optimizerVerification: {
        provider: values.provider,
        status: values.verificationStatus,
        credentialFingerprint: values.credentialFingerprint,
        requestedModel: values.model,
        responseModel: values.responseModel,
        checkedAt: values.checkedAt.toISOString(),
        endpointLabel: values.endpointLabel,
      },
    },
  };
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: schema.providerConnections.id })
      .from(schema.providerConnections)
      .where(conditions)
      .limit(1);
    if (existing) {
      await tx
        .update(schema.providerConnections)
        .set(connectionValues)
        .where(eq(schema.providerConnections.id, existing.id));
    } else {
      await tx.insert(schema.providerConnections).values({
        projectId,
        ...connectionValues,
      });
    }
  });
}

export function fingerprintForOptimizerCheck(
  provider: OptimizerProviderId,
): string | null {
  const apiKey =
    process.env[optimizerCredentialEnvironmentName(provider)]?.trim();
  return apiKey ? campusCredentialFingerprint(apiKey) : null;
}
