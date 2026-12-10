import { and, asc, eq } from "drizzle-orm";
import { schema } from "@promptlab/db";

import { databaseOrUnavailable, parseRouteId, safeApiFailure } from "@/lib/api";
import { summarizeRunTokenUsage } from "@/lib/run-token-usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Per-step token ledger for one run; reads only usage events, never outputs. */
export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string; runId: string }> },
) {
  const { projectId: rawProjectId, runId: rawRunId } = await context.params;
  const projectId = parseRouteId(rawProjectId);
  const runId = parseRouteId(rawRunId);
  if (!projectId || !runId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  try {
    const events = await database.db
      .select({
        eventType: schema.runEvents.eventType,
        payload: schema.runEvents.payload,
      })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, projectId),
          eq(schema.runEvents.runId, runId),
          eq(schema.runEvents.eventType, "usage.snapshot"),
        ),
      )
      .orderBy(asc(schema.runEvents.sequence))
      .limit(500);
    return Response.json(
      summarizeRunTokenUsage(events, {
        mode:
          new URL(request.url).searchParams.get("mode") === "workspace_chat"
            ? "workspace_chat"
            : undefined,
      }),
      {
        headers: { "cache-control": "no-store" },
      },
    );
  } catch (error) {
    void error;
    return safeApiFailure();
  }
}
