import type { WorkspaceSourceManifest } from "@promptlab/contracts";
import {
  isWorkspaceSourceManifestCurrent,
  retrieveKnowledgeContext,
  type Database,
  type RetrievalRequest,
  type RetrievalResult,
} from "@promptlab/db";
import {
  createWorkspaceQueryEmbedding,
  type KnowledgeEmbeddingAdapter,
} from "./knowledge-embedding-runtime.ts";

type WorkspaceRetrievalStrategy =
  "auto" | "lexical" | "graph" | "full_context" | "hybrid";

export interface WorkspaceTargetRetrievalAttempt {
  retrieval: RetrievalResult;
  fallbackReason: string | null;
}

/**
 * Retrieve from the exact frozen Workspace source selection. Auto uses hybrid
 * lexical and semantic retrieval for the knowledge route. Explicit lexical
 * keeps the all-prompt-terms behavior and, on a miss, retries with meaningful
 * task terms while preserving the original task string and selected-source
 * scope. No-match results remain empty.
 */
export async function retrieveWorkspaceTargetSourceContext(input: {
  db: Database;
  projectId: string;
  sourceIds: readonly string[];
  sourceManifest: WorkspaceSourceManifest;
  requestedStrategy: WorkspaceRetrievalStrategy;
  originalTask: string;
  /** Bounds returned search evidence when called from the staged chat tool. */
  limit?: number;
  graphSnapshotId?: string | null;
  runId?: string | null;
  maxEstimatedContextTokens: number;
  embeddingAdapter?: KnowledgeEmbeddingAdapter | null;
  embeddingRequestedModel?: string | null;
  embeddingUnavailableReason?: string | null;
  retrieve?: (
    db: Database,
    request: RetrievalRequest,
  ) => Promise<RetrievalResult>;
}): Promise<WorkspaceTargetRetrievalAttempt[]> {
  if (!input.sourceIds.length) return [];

  const requestedSourceIds = [...input.sourceIds];
  const requestedManifest = input.sourceManifest.sources.filter((source) =>
    requestedSourceIds.includes(source.documentId),
  );
  if (requestedManifest.length !== requestedSourceIds.length) {
    throw new Error("WORKSPACE_SOURCE_MANIFEST_MISSING");
  }

  const assertSourceManifestCurrent = async () => {
    if (
      !(await isWorkspaceSourceManifestCurrent(
        input.db,
        input.projectId,
        input.sourceManifest,
      ))
    ) {
      throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
    }
  };
  const strategy =
    input.requestedStrategy === "auto" ? "hybrid" : input.requestedStrategy;
  const retrieve = input.retrieve ?? retrieveKnowledgeContext;
  const queryEmbedding =
    strategy === "hybrid"
      ? await createWorkspaceQueryEmbedding({
          db: input.db,
          projectId: input.projectId,
          query: input.originalTask,
          selectedSourceIds: requestedSourceIds,
          sourceManifest: input.sourceManifest,
          adapter: input.embeddingAdapter ?? null,
          requestedModel: input.embeddingRequestedModel ?? null,
          ...(input.embeddingUnavailableReason === undefined
            ? {}
            : { unavailableReason: input.embeddingUnavailableReason }),
          beforeEgress: assertSourceManifestCurrent,
        })
      : null;
  const runRetrieval = async (
    lexicalQueryMode?: RetrievalRequest["lexicalQueryMode"],
  ) => {
    await assertSourceManifestCurrent();
    const request: RetrievalRequest = {
      projectId: input.projectId,
      query: input.originalTask,
      strategy,
      sourceIds: requestedSourceIds,
      sourceManifest: requestedManifest,
      snapshotId: strategy === "graph" ? (input.graphSnapshotId ?? null) : null,
      bounds: {
        maxEstimatedContextTokens: input.maxEstimatedContextTokens,
      },
      ...(input.limit === undefined ? {} : { maxEvidenceItems: input.limit }),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(lexicalQueryMode ? { lexicalQueryMode } : {}),
      ...(queryEmbedding?.embedding
        ? {
            embedding: {
              profile: queryEmbedding.embedding.profile,
              ...(queryEmbedding.embedding.compatibleProfiles
                ? {
                    compatibleProfiles:
                      queryEmbedding.embedding.compatibleProfiles,
                  }
                : {}),
              queryVector: queryEmbedding.embedding.queryVector,
            },
          }
        : {}),
    };
    const result = await retrieve(input.db, request);
    await assertSourceManifestCurrent();
    const fallbackReason = queryEmbedding?.reason ?? result.fallbackReason;
    const retrieval =
      fallbackReason === result.fallbackReason
        ? result
        : { ...result, fallbackReason };
    return retrieval;
  };

  const initial = await runRetrieval();
  if (input.requestedStrategy !== "lexical" || initial.evidence.length > 0) {
    return [{ retrieval: initial, fallbackReason: initial.fallbackReason }];
  }

  const taskTerms = await runRetrieval("task_terms");
  return [
    { retrieval: initial, fallbackReason: initial.fallbackReason },
    {
      retrieval: taskTerms,
      fallbackReason: "lexical_all_prompt_terms_no_match_task_terms_retry",
    },
  ];
}
