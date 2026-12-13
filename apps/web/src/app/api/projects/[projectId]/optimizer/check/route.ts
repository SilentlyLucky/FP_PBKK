import { eq } from "drizzle-orm";
import { OptimizerSelectionSchema } from "@promptlab/contracts";
import { schema } from "@promptlab/db";
import {
  optimizerCredentialFingerprintFromEnvironment,
  optimizerModelIsConfigured,
} from "@promptlab/providers";

import { databaseOrUnavailable, parseRouteId, safeApiFailure } from "@/lib/api";
import { optimizerSettingsPayload } from "@/lib/server/optimizer-settings";
import { verifyOptimizerConnectionNow } from "@/lib/server/optimizer-verify";
import { isSameOriginMutationRequest } from "@/lib/server/same-origin-mutation";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  if (!isSameOriginMutationRequest(request)) {
    return Response.json(
      { error: "CROSS_ORIGIN_MUTATION_BLOCKED" },
      { status: 403 },
    );
  }
  const projectId = parseRouteId((await context.params).projectId);
  if (!projectId)
    return Response.json({ error: "INVALID_PROJECT_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "INVALID_JSON" }, { status: 400 });
  }
  const parsed = OptimizerSelectionSchema.safeParse(body);
  if (
    !parsed.success ||
    !optimizerModelIsConfigured(parsed.data.provider, parsed.data.model)
  ) {
    return Response.json(
      {
        error: "OPTIMIZER_NOT_CONFIGURED",
        message: "Provider atau model belum diatur di server.",
      },
      { status: 409 },
    );
  }
  const [project] = await database.db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);
  if (!project)
    return Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });

  const provider = parsed.data.provider;
  const model = parsed.data.model;
  if (!optimizerCredentialFingerprintFromEnvironment(provider))
    return Response.json(
      {
        error: "OPTIMIZER_NOT_CONFIGURED",
        message: "API key belum diatur di server.",
      },
      { status: 409 },
    );
  try {
    const outcome = await verifyOptimizerConnectionNow(
      database.db,
      projectId,
      provider,
      model,
    );
    if (!outcome.ok && outcome.reason !== "request_failed") {
      return Response.json(
        {
          error: "OPTIMIZER_NOT_CONFIGURED",
          message:
            outcome.reason === "missing_credentials"
              ? "API key atau endpoint belum diatur di server."
              : "Provider atau model belum diatur di server.",
        },
        { status: 409 },
      );
    }
    if (!outcome.ok) {
      return Response.json(
        {
          ok: false,
          message:
            "Pemeriksaan koneksi gagal. Periksa konfigurasi provider di server.",
          checkedAt: outcome.checkedAt.toISOString(),
        },
        { status: 502 },
      );
    }
    const payload = await optimizerSettingsPayload(database.db, projectId);
    return Response.json({
      ok: true,
      message:
        "Koneksi berhasil diverifikasi. Pemeriksaan ini mengirim satu permintaan kecil dan dapat memakai kuota provider.",
      checkedAt: outcome.checkedAt.toISOString(),
      connection: payload?.connection ?? null,
    });
  } catch {
    return safeApiFailure();
  }
}
