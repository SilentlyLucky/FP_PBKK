import { and, desc, eq, max } from "drizzle-orm";
import { OptimizerProviderIdSchema } from "@promptlab/contracts";
import { schema } from "@promptlab/db";
import { optimizerProviderStatusesFromEnvironment } from "@promptlab/providers";

import { databaseOrUnavailable, parseRouteId, safeApiFailure } from "@/lib/api";
import { verifyOptimizerConnectionNow } from "@/lib/server/optimizer-verify";
import { isSameOriginMutationRequest } from "@/lib/server/same-origin-mutation";

export const runtime = "nodejs";

const OPTIMIZER_PAUSE_REASONS = new Set([
  "optimizer_unverified",
  "optimizer_model_required",
  "optimizer_auth_required",
]);

/**
 * Recovers a run that was paused before any inference was sent. It
 * re-verifies the optimizer when that was the cause, then closes the paused
 * run so the conversation can send the same message again.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string; runId: string }> },
) {
  if (!isSameOriginMutationRequest(request)) {
    return Response.json(
      { error: "CROSS_ORIGIN_MUTATION_BLOCKED" },
      { status: 403 },
    );
  }
  const { projectId: rawProjectId, runId: rawRunId } = await context.params;
  const projectId = parseRouteId(rawProjectId);
  const runId = parseRouteId(rawRunId);
  if (!projectId || !runId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  const db = database.db;

  try {
    const [run] = await db
      .select({ status: schema.runs.status, errorCode: schema.runs.errorCode })
      .from(schema.runs)
      .where(
        and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
      )
      .limit(1);
    if (!run) return Response.json({ error: "RUN_NOT_FOUND" }, { status: 404 });
    if (!run.status.startsWith("paused_")) {
      return Response.json({
        status: run.status,
        retried: false,
        verified: null,
      });
    }

    const [lastStatus] = await db
      .select({ payload: schema.runEvents.payload })
      .from(schema.runEvents)
      .where(
        and(
          eq(schema.runEvents.projectId, projectId),
          eq(schema.runEvents.runId, runId),
          eq(schema.runEvents.eventType, "run.status"),
        ),
      )
      .orderBy(desc(schema.runEvents.sequence))
      .limit(1);
    const reason =
      typeof lastStatus?.payload.reason === "string"
        ? lastStatus.payload.reason
        : run.errorCode;

    let verified: boolean | null = null;
    if (reason && OPTIMIZER_PAUSE_REASONS.has(reason)) {
      const [project] = await db
        .select({
          optimizerProvider: schema.projects.optimizerProvider,
          optimizerModel: schema.projects.optimizerModel,
        })
        .from(schema.projects)
        .where(eq(schema.projects.id, projectId))
        .limit(1);
      const provider = OptimizerProviderIdSchema.safeParse(
        project?.optimizerProvider,
      );
      const model = provider.success
        ? (project?.optimizerModel ??
          optimizerProviderStatusesFromEnvironment().find(
            (item) => item.provider === provider.data,
          )?.defaultModel ??
          null)
        : null;
      verified =
        provider.success && model
          ? (
              await verifyOptimizerConnectionNow(
                db,
                projectId,
                provider.data,
                model,
              )
            ).ok
          : false;
    }

    // A paused run never sent inference, so closing it is always safe.
    const closed = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(
          and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
        )
        .for("update");
      if (!locked?.status.startsWith("paused_")) return locked?.status ?? null;
      const now = new Date();
      await tx
        .update(schema.runs)
        .set({ status: "canceled", cancelRequestedAt: now, finishedAt: now })
        .where(
          and(eq(schema.runs.projectId, projectId), eq(schema.runs.id, runId)),
        );
      const [last] = await tx
        .select({ sequence: max(schema.runEvents.sequence) })
        .from(schema.runEvents)
        .where(
          and(
            eq(schema.runEvents.projectId, projectId),
            eq(schema.runEvents.runId, runId),
          ),
        );
      await tx.insert(schema.runEvents).values({
        projectId,
        runId,
        sequence: (last?.sequence ?? 0) + 1,
        eventType: "run.status",
        payload: {
          status: "canceled",
          reason: "paused_run_closed_for_retry",
          remoteOutcomeMayBeUnknown: false,
        },
      });
      return "canceled";
    });

    return Response.json({
      status: closed,
      retried: closed === "canceled",
      reason: reason ?? null,
      verified,
    });
  } catch {
    return safeApiFailure();
  }
}
