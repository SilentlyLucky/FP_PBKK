import {
  schema,
  deleteKnowledgeSource,
  getKnowledgeSource,
  replaceKnowledgeSource,
  setKnowledgeSourcePermission,
} from "@promptlab/db";
import { and, eq, isNull } from "drizzle-orm";
import { knowledgeSnapshotStoreFromEnvironment } from "@promptlab/tools";

import { databaseOrUnavailable, parseRouteId } from "@/lib/api";
import {
  knowledgeErrorResponse,
  parseKnowledgeSourceForm,
} from "@/lib/knowledge-api";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string; sourceId: string }> },
) {
  const { projectId: rawProjectId, sourceId: rawSourceId } =
    await context.params;
  const projectId = parseRouteId(rawProjectId);
  const sourceId = parseRouteId(rawSourceId);
  if (!projectId || !sourceId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  try {
    const version = new URL(request.url).searchParams.get("original");
    if (version !== null) {
      if (!/^[1-9]\d{0,8}$/.test(version))
        return Response.json({ error: "INVALID_VERSION" }, { status: 400 });
      const docs = schema.documents;
      const versions = schema.documentVersions;
      const [active] = await database.db
        .select({
          digest: versions.rawByteSha256,
          original: schema.documentOriginals.content,
        })
        .from(docs)
        .innerJoin(
          schema.projects,
          and(
            eq(schema.projects.id, docs.projectId),
            isNull(schema.projects.deletedAt),
          ),
        )
        .innerJoin(
          versions,
          and(
            eq(versions.projectId, docs.projectId),
            eq(versions.documentId, docs.id),
            eq(versions.id, docs.activeVersionId),
          ),
        )
        .leftJoin(
          schema.documentOriginals,
          and(
            eq(schema.documentOriginals.projectId, docs.projectId),
            eq(schema.documentOriginals.sha256, versions.rawByteSha256),
          ),
        )
        .where(
          and(
            eq(docs.projectId, projectId),
            eq(docs.id, sourceId),
            isNull(docs.deletedAt),
            eq(versions.eligible, true),
            eq(versions.version, Number(version)),
          ),
        )
        .limit(1);
      if (!active?.digest)
        return Response.json(
          { error: "ORIGINAL_UNAVAILABLE" },
          { status: 404 },
        );
      // Older versions only have a project-scoped snapshot on disk.
      const bytes =
        active.original ??
        (await knowledgeSnapshotStoreFromEnvironment().read(
          projectId,
          active.digest,
        ));
      return new Response(new Uint8Array(bytes), {
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Type": "application/octet-stream",
          "Content-Disposition": "attachment",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }
    const source = await getKnowledgeSource(database.db, projectId, sourceId);
    return Response.json({ source });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ projectId: string; sourceId: string }> },
) {
  const { projectId: rawProjectId, sourceId: rawSourceId } =
    await context.params;
  const projectId = parseRouteId(rawProjectId);
  const sourceId = parseRouteId(rawSourceId);
  if (!projectId || !sourceId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;

  try {
    const form = await parseKnowledgeSourceForm(request);
    const source = await replaceKnowledgeSource(database.db, {
      ...form,
      projectId,
      sourceId,
    });
    return Response.json({ source });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ projectId: string; sourceId: string }> },
) {
  const { projectId: rawProjectId, sourceId: rawSourceId } =
    await context.params;
  const projectId = parseRouteId(rawProjectId);
  const sourceId = parseRouteId(rawSourceId);
  if (!projectId || !sourceId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;

  try {
    await request.json();
  } catch {
    return Response.json({ error: "INVALID_JSON" }, { status: 400 });
  }
  try {
    await setKnowledgeSourcePermission(
      database.db,
      projectId,
      sourceId,
      "campus_indexer_allowed",
    );
    return Response.json({ sourceId, permission: "campus_indexer_allowed" });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ projectId: string; sourceId: string }> },
) {
  const { projectId: rawProjectId, sourceId: rawSourceId } =
    await context.params;
  const projectId = parseRouteId(rawProjectId);
  const sourceId = parseRouteId(rawSourceId);
  if (!projectId || !sourceId)
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;
  try {
    await deleteKnowledgeSource(database.db, projectId, sourceId);
    return Response.json({ sourceId, deleted: true });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}
