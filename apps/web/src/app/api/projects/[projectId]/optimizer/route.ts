import { and, eq } from "drizzle-orm";
import { OptimizerProviderIdSchema } from "@promptlab/contracts";
import { schema } from "@promptlab/db";

import { databaseOrUnavailable, parseRouteId, safeApiFailure } from "@/lib/api";
import {
  optimizerSettingsPayload,
  parseOptimizerSelection,
} from "@/lib/server/optimizer-settings";
import { isSameOriginMutationRequest } from "@/lib/server/same-origin-mutation";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const projectId = parseRouteId((await context.params).projectId);
  if (!projectId)
    return Response.json({ error: "INVALID_PROJECT_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  try {
    const payload = await optimizerSettingsPayload(database.db, projectId);
    return payload
      ? Response.json(payload)
      : Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
  } catch {
    return safeApiFailure();
  }
}

export async function PUT(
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
  const selection = parseOptimizerSelection(body);
  if (!selection)
    return Response.json(
      {
        error: "OPTIMIZER_NOT_CONFIGURED",
        message: "Provider atau model belum diatur di server.",
      },
      { status: 409 },
    );
  try {
    const [project] = await database.db
      .update(schema.projects)
      .set({
        optimizerProvider: OptimizerProviderIdSchema.parse(selection.provider),
        optimizerModel: selection.model,
        updatedAt: new Date(),
      })
      .where(eq(schema.projects.id, projectId))
      .returning({ id: schema.projects.id });
    if (!project)
      return Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
    const payload = await optimizerSettingsPayload(database.db, projectId);
    return payload
      ? Response.json(payload)
      : Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
  } catch {
    return safeApiFailure();
  }
}
