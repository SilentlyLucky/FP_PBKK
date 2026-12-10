import { and, eq, isNull } from "drizzle-orm";
import { TargetProviderIdSchema } from "@promptlab/contracts";
import { schema } from "@promptlab/db";

import { databaseOrUnavailable, parseRouteId, safeApiFailure } from "@/lib/api";
import { isSameOriginMutationRequest } from "@/lib/server/same-origin-mutation";

export const runtime = "nodejs";

/** The project's main (target) model provider: Codex or Claude Code. */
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
    const [project] = await database.db
      .select({ targetProvider: schema.projects.targetProvider })
      .from(schema.projects)
      .where(
        and(eq(schema.projects.id, projectId), isNull(schema.projects.deletedAt)),
      )
      .limit(1);
    if (!project)
      return Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
    const provider = TargetProviderIdSchema.safeParse(project.targetProvider);
    return Response.json({
      provider: provider.success ? provider.data : "codex_app_server",
    });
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
  const provider = TargetProviderIdSchema.safeParse(
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).provider
      : null,
  );
  if (!provider.success)
    return Response.json({ error: "INVALID_TARGET_PROVIDER" }, { status: 400 });
  try {
    const [project] = await database.db
      .update(schema.projects)
      .set({ targetProvider: provider.data, updatedAt: new Date() })
      .where(
        and(eq(schema.projects.id, projectId), isNull(schema.projects.deletedAt)),
      )
      .returning({ targetProvider: schema.projects.targetProvider });
    if (!project)
      return Response.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
    return Response.json({ provider: provider.data });
  } catch {
    return safeApiFailure();
  }
}
