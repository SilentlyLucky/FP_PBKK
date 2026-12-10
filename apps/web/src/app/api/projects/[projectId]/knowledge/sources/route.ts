import {
  createKnowledgeSource,
  DEFAULT_KNOWLEDGE_SOURCE_PAGE_SIZE,
  getKnowledgeEmbeddingIndexReadiness,
  listKnowledgeSourcePage,
  MAX_KNOWLEDGE_SOURCE_PAGE_SIZE,
  MAX_KNOWLEDGE_SOURCE_BYTES,
} from "@promptlab/db";
import { knowledgeSnapshotStoreFromEnvironment } from "@promptlab/tools";

import { databaseOrUnavailable, parseRouteId } from "@/lib/api";
import {
  knowledgeErrorResponse,
  parseKnowledgeSourceForm,
} from "@/lib/knowledge-api";

export const runtime = "nodejs";

const allowedSourceStatuses = new Set([
  "all",
  "indexed",
  "pending",
  "review",
  "local",
]);

function singleQueryValue(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1
    ? values[0]
    : values.length === 0
      ? null
      : undefined;
}

function positiveInteger(value: string | null, fallback: number) {
  if (value === null) return fallback;
  if (!/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const { projectId: rawProjectId } = await context.params;
  const projectId = parseRouteId(rawProjectId);
  if (!projectId)
    return Response.json({ error: "INVALID_PROJECT_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;

  const params = new URL(request.url).searchParams;
  const pageValue = singleQueryValue(params, "page");
  const pageSizeValue = singleQueryValue(params, "pageSize");
  const searchValue = singleQueryValue(params, "search");
  const statusValue = singleQueryValue(params, "status");
  const typeValue = singleQueryValue(params, "type");
  const idsValue = singleQueryValue(params, "ids");
  if (
    pageValue === undefined ||
    pageSizeValue === undefined ||
    searchValue === undefined ||
    statusValue === undefined ||
    typeValue === undefined ||
    idsValue === undefined
  ) {
    return Response.json({ error: "INVALID_QUERY" }, { status: 400 });
  }
  let sourceIds: string[] | undefined;
  if (idsValue !== null) {
    const requestedIds = idsValue.split(",");
    if (
      requestedIds.length > MAX_KNOWLEDGE_SOURCE_PAGE_SIZE ||
      requestedIds.some((requestedId) => !requestedId.trim())
    ) {
      return Response.json({ error: "INVALID_QUERY" }, { status: 400 });
    }
    const seenIds = new Set<string>();
    sourceIds = [];
    for (const requestedId of requestedIds) {
      const sourceId = parseRouteId(requestedId.trim());
      if (!sourceId || seenIds.has(sourceId.toLowerCase())) {
        return Response.json({ error: "INVALID_QUERY" }, { status: 400 });
      }
      seenIds.add(sourceId.toLowerCase());
      sourceIds.push(sourceId);
    }
  }
  const page = positiveInteger(pageValue, 1);
  const pageSize = positiveInteger(
    pageSizeValue,
    sourceIds?.length ?? DEFAULT_KNOWLEDGE_SOURCE_PAGE_SIZE,
  );
  const search = searchValue?.trim() ?? "";
  const status = statusValue ?? "all";
  const type = typeValue?.trim() ?? "";
  if (
    page === null ||
    pageSize === null ||
    pageSize > MAX_KNOWLEDGE_SOURCE_PAGE_SIZE ||
    search.length > 200 ||
    type.length > 64 ||
    !allowedSourceStatuses.has(status)
  ) {
    return Response.json({ error: "INVALID_QUERY" }, { status: 400 });
  }

  try {
    const result = await listKnowledgeSourcePage(database.db, projectId, {
      page,
      pageSize,
      search,
      status: status as "all" | "indexed" | "pending" | "review" | "local",
      type,
      ...(sourceIds === undefined ? {} : { sourceIds }),
    });
    const semanticReadiness = await getKnowledgeEmbeddingIndexReadiness(
      database.db,
      {
        projectId,
        selectedSourceIds: result.sources.map((source) => source.id),
      },
    );
    const semanticReadinessBySource = new Map(
      semanticReadiness.map((item) => [item.sourceId, item]),
    );
    return Response.json({
      projectId,
      ...result,
      sources: result.sources.map(({ sourceMetadata, ...source }) => {
        void sourceMetadata;
        return {
          ...source,
          semanticReadiness: semanticReadinessBySource.get(source.id) ?? null,
        };
      }),
    });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const { projectId: rawProjectId } = await context.params;
  const projectId = parseRouteId(rawProjectId);
  if (!projectId)
    return Response.json({ error: "INVALID_PROJECT_ID" }, { status: 400 });
  const database = databaseOrUnavailable();
  if ("response" in database) return database.response;

  try {
    const { rawBytes, ...form } = await parseKnowledgeSourceForm(request);
    const snapshot = rawBytes
      ? await knowledgeSnapshotStoreFromEnvironment().put(projectId, rawBytes)
      : null;
    const source = await createKnowledgeSource(database.db, {
      ...form,
      projectId,
      ...(snapshot
        ? {
            rawByteSha256: snapshot.sha256,
            rawByteSize: snapshot.size,
          }
        : {}),
    });
    return Response.json({ source }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "KnowledgeOperationError" &&
      "code" in error &&
      error.code === "SOURCE_TOO_LARGE"
    ) {
      const details =
        "details" in error && error.details && typeof error.details === "object"
          ? (error.details as Record<string, unknown>)
          : {};
      return Response.json(
        {
          error: "SOURCE_TOO_LARGE",
          maxBytes:
            typeof details.limitBytes === "number"
              ? details.limitBytes
              : MAX_KNOWLEDGE_SOURCE_BYTES,
          details,
        },
        { status: 413 },
      );
    }
    return knowledgeErrorResponse(error);
  }
}
