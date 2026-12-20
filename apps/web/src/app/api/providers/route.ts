import {
  createVllmTarget,
  vllmTargetModels,
  vllmTargetVerificationMatches,
} from "@promptlab/providers";
import { unknownCampusCapabilities } from "@promptlab/providers/campus-verification";
import { schema, type Database } from "@promptlab/db";
import type { ProviderConnectionState } from "@promptlab/contracts";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { databaseOrUnavailable } from "@/lib/api";
import { optimizerSettingsPayload } from "@/lib/server/optimizer-settings";
import { verifyOptimizerConnectionNow } from "@/lib/server/optimizer-verify";
import { isSameOriginMutationRequest } from "@/lib/server/same-origin-mutation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// PromptLab runs only on Senopati, the campus vLLM server. This route reports
// whether Senopati is verified for a project and runs that verification.

type ProjectPrerequisite = "satisfied" | "missing" | "unknown";

interface ProjectRow {
  id: string;
}

interface TargetRow {
  projectId: string;
  connectionStatus: string;
  requestedModel: string | null;
  responseModel: string | null;
  capabilitySnapshot: unknown;
  checkedAt: Date | null;
}

const SENOPATI_LABEL = "Senopati";

function noStoreJson(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store, max-age=0");
  return Response.json(body, { ...init, headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function senopatiState(
  projects: ProjectRow[],
  rows: TargetRow[],
): ProviderConnectionState {
  const models = vllmTargetModels();
  const requestedModel =
    rows.find((row) => models.some((model) => model.id === row.requestedModel))
      ?.requestedModel ??
    models[0]?.id ??
    null;
  const valid = rows.filter(
    (row) =>
      requestedModel &&
      row.requestedModel === requestedModel &&
      row.connectionStatus === "verified" &&
      vllmTargetVerificationMatches(row.capabilitySnapshot, requestedModel),
  );
  const verified =
    projects.length > 0 &&
    projects.every((project) =>
      valid.some((row) => row.projectId === project.id),
    );
  return {
    provider: "vllm_local",
    role: "target",
    requestedModel,
    status: !requestedModel
      ? "unavailable"
      : verified
        ? "verified"
        : "configured_unverified",
    responseModel: verified ? (valid[0]?.responseModel ?? null) : null,
    endpointLabel: SENOPATI_LABEL,
    checkedAt: verified ? (valid[0]?.checkedAt?.toISOString() ?? null) : null,
    reason: !requestedModel
      ? "Senopati belum tersedia di server."
      : verified
        ? "Senopati siap menjawab pesan."
        : "Verifikasi Senopati untuk proyek ini.",
    capabilities: unknownCampusCapabilities("Kemampuan tambahan belum diuji."),
  };
}

function unavailableState(): ProviderConnectionState {
  return {
    ...senopatiState([], []),
    status: "unavailable",
    reason: "Database tidak tersedia. Senopati belum dapat diverifikasi.",
  };
}

async function providerStates(
  db: Database,
  projects: ProjectRow[],
): Promise<ProviderConnectionState[]> {
  const rows = projects.length
    ? await db
        .select({
          projectId: schema.providerConnections.projectId,
          connectionStatus: schema.providerConnections.connectionStatus,
          requestedModel: schema.providerConnections.requestedModel,
          responseModel: schema.providerConnections.responseModel,
          capabilitySnapshot: schema.providerConnections.capabilitySnapshot,
          checkedAt: schema.providerConnections.checkedAt,
        })
        .from(schema.providerConnections)
        .where(
          and(
            eq(schema.providerConnections.provider, "vllm_local"),
            eq(schema.providerConnections.role, "target"),
            inArray(
              schema.providerConnections.projectId,
              projects.map((project) => project.id),
            ),
          ),
        )
    : [];
  return [senopatiState(projects, rows as TargetRow[])];
}

async function saveTargetReceipt(
  db: Database,
  projectId: string,
  values: {
    requestedModel: string;
    responseModel: string | null;
    checkedAt: Date;
    snapshot: Record<string, unknown>;
  },
): Promise<void> {
  const conditions = and(
    eq(schema.providerConnections.projectId, projectId),
    eq(schema.providerConnections.provider, "vllm_local"),
    eq(schema.providerConnections.role, "target"),
  );
  const connectionValues = {
    provider: "vllm_local" as const,
    role: "target" as const,
    authKind: "environment_bearer",
    secretRef: null,
    endpointLabel: SENOPATI_LABEL,
    requestedModel: values.requestedModel,
    responseModel: values.responseModel,
    connectionStatus: "verified" as const,
    capabilitySnapshot: values.snapshot,
    checkedAt: values.checkedAt,
  };
  await db.transaction(async (transaction) => {
    const existing = await transaction
      .select({ id: schema.providerConnections.id })
      .from(schema.providerConnections)
      .where(conditions);
    if (existing.length) {
      await transaction
        .update(schema.providerConnections)
        .set(connectionValues)
        .where(conditions);
    } else {
      await transaction
        .insert(schema.providerConnections)
        .values({ projectId, ...connectionValues });
    }
  });
}

export async function GET(request: Request) {
  const requestedProjectId = new URL(request.url).searchParams.get("projectId");
  const projectId = requestedProjectId?.trim() ?? null;
  if (requestedProjectId !== null && (!projectId || projectId.length > 200)) {
    return noStoreJson(
      {
        outcome: "invalid_request",
        message: "ID proyek untuk status provider tidak valid.",
      },
      { status: 400 },
    );
  }
  const base = {
    vllmModels: vllmTargetModels(),
    mainTargetProvider: "vllm_local" as const,
  };
  const database = databaseOrUnavailable();
  if ("response" in database) {
    return noStoreJson({
      ...base,
      providers: [unavailableState()],
      projectPrerequisite: "unknown" satisfies ProjectPrerequisite,
    });
  }

  let projectPrerequisite: ProjectPrerequisite = "unknown";
  try {
    const projects = await database.db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(
        projectId
          ? and(
              eq(schema.projects.id, projectId),
              isNull(schema.projects.deletedAt),
            )
          : isNull(schema.projects.deletedAt),
      );
    if (projectId && projects.length === 0) {
      return noStoreJson(
        {
          outcome: "project_not_found",
          message: "Proyek aktif tidak ditemukan.",
        },
        { status: 404 },
      );
    }
    projectPrerequisite = projects.length > 0 ? "satisfied" : "missing";
    return noStoreJson({
      ...base,
      providers: await providerStates(database.db, projects),
      projectPrerequisite,
    });
  } catch {
    return noStoreJson({
      ...base,
      providers: [unavailableState()],
      projectPrerequisite,
    });
  }
}

/**
 * One button verifies Senopati for both jobs it does in a project: answering
 * messages (target) and planning sources (optimizer). Two short requests.
 */
async function verifySenopati(request: Request, body: Record<string, unknown>) {
  if (!isSameOriginMutationRequest(request))
    return noStoreJson({ outcome: "invalid_request" }, { status: 403 });
  if (
    typeof body.projectId !== "string" ||
    !body.projectId ||
    body.projectId.length > 200 ||
    typeof body.model !== "string" ||
    !body.model ||
    body.model.length > 200
  )
    return noStoreJson({ outcome: "invalid_request" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  try {
    const [project] = await database.db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.id, body.projectId),
          isNull(schema.projects.deletedAt),
        ),
      )
      .limit(1);
    const client = createVllmTarget(body.model);
    if (!project || !client)
      return noStoreJson(
        {
          outcome: "model_unavailable",
          message: "Senopati belum tersedia untuk proyek ini.",
        },
        { status: 409 },
      );
    const receipt = await client.verify(request.signal);
    await saveTargetReceipt(database.db, project.id, {
      requestedModel: body.model,
      ...receipt,
    });
    const settings = await optimizerSettingsPayload(database.db, project.id);
    const plannerModel = settings?.selection.model || body.model;
    const planner = await verifyOptimizerConnectionNow(
      database.db,
      project.id,
      "vllm_local",
      plannerModel,
    );
    if (!planner.ok)
      return noStoreJson(
        {
          outcome: "verification_failed",
          message:
            "Senopati menjawab, tetapi perencana sumber belum dapat diverifikasi. Periksa konfigurasi server.",
          providers: await providerStates(database.db, [project]),
          vllmModels: vllmTargetModels(),
        },
        { status: 502 },
      );
    return noStoreJson({
      outcome: "verified",
      message: "Senopati siap digunakan.",
      providers: await providerStates(database.db, [project]),
      vllmModels: vllmTargetModels(),
    });
  } catch {
    return noStoreJson(
      {
        outcome: "verification_failed",
        message: "Senopati belum dapat diverifikasi. Periksa koneksi server.",
      },
      { status: 502 },
    );
  }
}

export async function POST(request: Request) {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    return noStoreJson(
      {
        outcome: "invalid_request",
        message: "Request verifikasi harus dikirim sebagai JSON.",
      },
      { status: 415 },
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStoreJson(
      { outcome: "invalid_request", message: "Request JSON tidak valid." },
      { status: 400 },
    );
  }
  if (!isRecord(body)) {
    return noStoreJson(
      {
        outcome: "invalid_request",
        message: "Request verifikasi harus berupa object JSON.",
      },
      { status: 400 },
    );
  }
  if (body.action === "vllm-target-verify")
    return verifySenopati(request, body);
  return noStoreJson(
    {
      outcome: "invalid_request",
      message: "PromptLab hanya memakai Senopati.",
    },
    { status: 410 },
  );
}
