import { describe, expect, it, vi } from "vitest";

import type { WorkspaceSourceManifest } from "@promptlab/contracts";
import type { Database } from "@promptlab/db";
import { ProviderRequestError } from "@promptlab/providers";

import {
  createWorkspaceQueryEmbedding,
  executeKnowledgeEmbeddingJob,
  knowledgeEmbeddingJobFromOutbox,
  type KnowledgeEmbeddingAdapter,
  type KnowledgeEmbeddingRuntimeDependencies,
} from "./knowledge-embedding-runtime.ts";

const projectId = "0ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const sourceId = "1ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const versionId = "2ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const vector = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
const job = { projectId, sourceId, documentVersionId: versionId };
const sourceManifest: WorkspaceSourceManifest = {
  format: "promptlab-workspace-source-manifest-v1",
  sources: [
    {
      documentId: sourceId,
      documentVersionId: versionId,
      documentVersion: 1,
      checksum: "a".repeat(64),
      sourcePermission: "campus_indexer_allowed",
    },
  ],
};

function embeddingResult(model = "embeddinggemma:stable") {
  return {
    requestedModel: "embeddinggemma:latest",
    responseModel: model,
    dimensions: 768,
    vector,
  } as const;
}

function dependencies(
  overrides: Partial<KnowledgeEmbeddingRuntimeDependencies> = {},
): KnowledgeEmbeddingRuntimeDependencies {
  return {
    listChunkDescriptors: vi.fn(async () => []),
    getCurrentChunk: vi.fn(async () => null),
    hasExistingEmbedding: vi.fn(async () => false),
    upsertEmbedding: vi.fn(async () => ({
      id: "embedding-record",
      projectId,
      documentVersionId: versionId,
      chunkId: "chunk-1",
      profileId: "profile-1",
      profileChecksum: "b".repeat(64),
      chunkChecksum: "c".repeat(64),
      vector,
    })),
    getReadiness: vi.fn(async () => []),
    isSourceManifestCurrent: vi.fn(async () => true),
    getSourceChunkingVersions: vi.fn(async () => [
      {
        sourceId,
        documentVersionId: versionId,
        chunkingVersion: "knowledge-chunks-v1",
      },
    ]),
    ...overrides,
  };
}

function dependenciesForChunks(
  chunks: readonly {
    chunkId: string;
    chunkChecksum: string;
    content: string;
    chunkingVersion?: string | null;
  }[],
  overrides: Partial<KnowledgeEmbeddingRuntimeDependencies> = {},
): KnowledgeEmbeddingRuntimeDependencies {
  const chunksById = new Map(chunks.map((chunk) => [chunk.chunkId, chunk]));
  const listChunkDescriptors: KnowledgeEmbeddingRuntimeDependencies["listChunkDescriptors"] =
    async () =>
      chunks.map(({ chunkId, chunkChecksum, chunkingVersion }) => ({
        chunkId,
        chunkChecksum,
        chunkingVersion: chunkingVersion ?? "knowledge-chunks-v1",
      }));
  const getCurrentChunk: KnowledgeEmbeddingRuntimeDependencies["getCurrentChunk"] =
    async (_database, descriptor) => chunksById.get(descriptor.chunkId) ?? null;
  return dependencies({
    listChunkDescriptors: vi.fn(listChunkDescriptors),
    getCurrentChunk: vi.fn(getCurrentChunk),
    ...overrides,
  });
}

const db = {} as Database;

describe("knowledge embedding runtime", () => {
  it("embeds a large source with bounded concurrency", async () => {
    const chunks = Array.from({ length: 21 }, (_, index) => ({
      chunkId: `chunk-${index}`,
      chunkChecksum: "c".repeat(64),
      content: `isi ${index}`,
    }));
    const deps = dependenciesForChunks(chunks);
    let inFlight = 0;
    let peak = 0;
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return embeddingResult();
      }),
    };
    const startedAt = Date.now();
    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });
    expect(outcome.embeddedChunkCount).toBe(21);
    expect(adapter.embed).toHaveBeenCalledTimes(21);
    expect(deps.upsertEmbedding).toHaveBeenCalledTimes(21);
    expect(peak).toBe(4);
    expect(Date.now() - startedAt).toBeLessThan(21 * 5);
  });

  it("accepts only a valid embedding outbox event", () => {
    expect(
      knowledgeEmbeddingJobFromOutbox("knowledge.embedding.enqueue", job),
    ).toEqual(job);
    expect(knowledgeEmbeddingJobFromOutbox("run.enqueue", job)).toBeNull();
    expect(
      knowledgeEmbeddingJobFromOutbox("knowledge.embedding.enqueue", {
        ...job,
        sourceId: "not-an-id",
      }),
    ).toBeNull();
  });

  it("records endpoint absence without reading chunks or calling a provider", async () => {
    const deps = dependencies();
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter: null,
      requestedModel: null,
      unavailableReason: "embedding_endpoint_not_configured",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "not_checked",
      reason: "embedding_endpoint_not_configured",
      profile: null,
    });
    expect(deps.listChunkDescriptors).not.toHaveBeenCalled();
    expect(adapter.embed).not.toHaveBeenCalled();
  });

  it("does not send source text when the selected version is no longer eligible", async () => {
    const deps = dependencies({
      listChunkDescriptors: vi.fn(async () => []),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      reason: "source_version_not_current",
    });
    expect(adapter.embed).not.toHaveBeenCalled();
  });

  it("rechecks the active source version immediately before each egress", async () => {
    const chunk = {
      chunkId: "chunk-1",
      chunkChecksum: "c".repeat(64),
      content: "private selected source text",
    };
    const deps = dependenciesForChunks([chunk], {
      getCurrentChunk: vi.fn(async () => null),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome.reason).toBe("source_version_not_current");
    expect(deps.listChunkDescriptors).toHaveBeenCalledOnce();
    expect(deps.getCurrentChunk).toHaveBeenCalledOnce();
    expect(adapter.embed).not.toHaveBeenCalled();
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });

  it("indexes only current chunks and reports profile-bound readiness", async () => {
    const chunks = [
      {
        chunkId: "chunk-1",
        chunkChecksum: "c".repeat(64),
        content: "first selected source chunk",
      },
      {
        chunkId: "chunk-2",
        chunkChecksum: "d".repeat(64),
        content: "second selected source chunk",
      },
    ];
    const deps = dependenciesForChunks(chunks, {
      getReadiness: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkCount: 2,
          embeddedChunkCount: 2,
          status: "ready" as const,
        },
      ]),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(adapter.embed).toHaveBeenNthCalledWith(1, chunks[0]!.content);
    expect(adapter.embed).toHaveBeenNthCalledWith(2, chunks[1]!.content);
    expect(deps.upsertEmbedding).toHaveBeenCalledTimes(2);
    expect(deps.upsertEmbedding).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        projectId,
        documentVersionId: versionId,
        chunkId: "chunk-1",
        chunkChecksum: chunks[0]!.chunkChecksum,
        profile: expect.objectContaining({
          provider: "campus",
          requestedModel: "embeddinggemma:latest",
          observedModel: "embeddinggemma:stable",
          dimensions: 768,
          chunkingVersion: "knowledge-chunks-v1",
          queryTemplateVersion: "raw-text-v1",
          documentTemplateVersion: "raw-text-v1",
        }),
      }),
    );
    expect(outcome).toMatchObject({
      status: "ready",
      chunkCount: 2,
      embeddedChunkCount: 2,
      reason: null,
      profile: { observedModel: "embeddinggemma:stable" },
    });
  });

  it("records provider failures instead of reporting an index as ready", async () => {
    const chunk = {
      chunkId: "chunk-1",
      chunkChecksum: "c".repeat(64),
      content: "selected source text",
    };
    const deps = dependenciesForChunks([chunk]);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => {
        throw new ProviderRequestError(
          "AUTH_REQUIRED",
          "redacted provider error",
        );
      }),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "campus_embedding_auth_required",
    });
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });

  it("marks transient provider failures for queue retry", async () => {
    const chunk = {
      chunkId: "chunk-1",
      chunkChecksum: "c".repeat(64),
      content: "selected source text",
    };
    const deps = dependenciesForChunks([chunk]);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => {
        throw new ProviderRequestError(
          "PROVIDER_TIMEOUT",
          "redacted provider error",
          true,
        );
      }),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "campus_embedding_provider_timeout",
      retryable: true,
    });
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });

  it("writes new vectors with the source version's recorded chunker profile", async () => {
    const chunk = {
      chunkId: "chunk-structure-v2",
      chunkChecksum: "c".repeat(64),
      content: "selected source text",
      chunkingVersion: "structure-aware-utf8-v2",
    };
    const deps = dependenciesForChunks([chunk]);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome.profile?.chunkingVersion).toBe("structure-aware-utf8-v2");
    expect(deps.upsertEmbedding).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        profile: expect.objectContaining({
          chunkingVersion: "structure-aware-utf8-v2",
        }),
      }),
    );
  });

  it("fails closed before embedding when a source version has mixed chunker metadata", async () => {
    const chunks = [
      {
        chunkId: "chunk-old",
        chunkChecksum: "c".repeat(64),
        content: "old chunk",
        chunkingVersion: "knowledge-chunks-v1",
      },
      {
        chunkId: "chunk-new",
        chunkChecksum: "d".repeat(64),
        content: "new chunk",
        chunkingVersion: "structure-aware-utf8-v2",
      },
    ];
    const deps = dependenciesForChunks(chunks);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "embedding_chunking_profile_mixed",
      profile: null,
    });
    expect(adapter.embed).not.toHaveBeenCalled();
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });

  it("does not index vectors for unsupported chunker profiles", async () => {
    const chunk = {
      chunkId: "chunk-caller-supplied",
      chunkChecksum: "c".repeat(64),
      content: "caller supplied chunks",
      chunkingVersion: "caller-supplied-v1",
    };
    const deps = dependenciesForChunks([chunk]);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "embedding_chunking_profile_unsupported",
      profile: null,
    });
    expect(adapter.embed).not.toHaveBeenCalled();
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });

  it("rejects malformed document vectors before persistence", async () => {
    const chunk = {
      chunkId: "chunk-1",
      chunkChecksum: "c".repeat(64),
      content: "selected source text",
    };
    const deps = dependenciesForChunks([chunk]);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => ({ ...embeddingResult(), vector: [1] })),
    };

    const outcome = await executeKnowledgeEmbeddingJob({
      db,
      job,
      adapter,
      requestedModel: "embeddinggemma:latest",
      dependencies: deps,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "embedding_response_invalid",
      profile: null,
    });
    expect(deps.upsertEmbedding).not.toHaveBeenCalled();
  });
});

describe("workspace query embeddings", () => {
  it("runs source validation before query egress and skips it without a provider", async () => {
    const localOnlyManifest = {
      ...sourceManifest,
      sources: [
        { ...sourceManifest.sources[0]!, sourcePermission: "local_only" },
      ],
    } as unknown as WorkspaceSourceManifest;
    const deps = dependencies();
    const beforeEgress = vi.fn(async () => {
      if (
        localOnlyManifest.sources.some(
          (source) => source.sourcePermission !== "campus_indexer_allowed",
        )
      ) {
        throw new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
      }
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const localOnly = createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "query text",
      selectedSourceIds: [sourceId],
      sourceManifest: localOnlyManifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress,
      dependencies: deps,
    });
    await expect(localOnly).rejects.toThrow(
      "WORKSPACE_SOURCE_MANIFEST_CHANGED",
    );
    const endpointMissing = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "query text",
      selectedSourceIds: [sourceId],
      sourceManifest,
      adapter: null,
      requestedModel: null,
      unavailableReason: "embedding_endpoint_not_configured",
      beforeEgress,
      dependencies: deps,
    });

    expect(endpointMissing.reason).toBe("embedding_endpoint_not_configured");
    expect(beforeEgress).toHaveBeenCalledOnce();
    expect(adapter.embed).not.toHaveBeenCalled();
  });

  it("uses the query only after a fresh permission check and a matching ready profile", async () => {
    const deps = dependencies({
      getReadiness: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkCount: 1,
          embeddedChunkCount: 1,
          status: "ready" as const,
        },
      ]),
    });
    const beforeEgress = vi.fn(async () => undefined);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "only the user query",
      selectedSourceIds: [sourceId],
      sourceManifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress,
      dependencies: deps,
    });

    expect(beforeEgress).toHaveBeenCalledOnce();
    expect(adapter.embed).toHaveBeenCalledOnce();
    expect(adapter.embed).toHaveBeenCalledWith("only the user query");
    expect(outcome.reason).toBeNull();
    expect(outcome.embedding?.profile.observedModel).toBe(
      "embeddinggemma:stable",
    );
    expect(outcome.embedding?.profile.chunkingVersion).toBe(
      "knowledge-chunks-v1",
    );
    expect(outcome.embedding?.queryVector).toEqual(vector);
  });

  it("falls back explicitly when no selected source has the query profile indexed", async () => {
    const deps = dependencies({
      getReadiness: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkCount: 1,
          embeddedChunkCount: 0,
          status: "not_indexed" as const,
        },
      ]),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "only the user query",
      selectedSourceIds: [sourceId],
      sourceManifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress: vi.fn(async () => undefined),
      dependencies: deps,
    });

    expect(outcome).toEqual({
      embedding: null,
      reason: "semantic_index_not_ready",
    });
  });

  it.each([
    ["legacy source metadata", "knowledge-chunks-v1"],
    ["structure-aware source metadata", "structure-aware-utf8-v2"],
  ])(
    "uses the matching query profile for %s",
    async (_label, chunkingVersion) => {
      const deps = dependencies({
        getSourceChunkingVersions: vi.fn(async () => [
          { sourceId, documentVersionId: versionId, chunkingVersion },
        ]),
        getReadiness: vi.fn(async () => [
          {
            sourceId,
            documentVersionId: versionId,
            chunkCount: 1,
            embeddedChunkCount: 1,
            status: "ready" as const,
          },
        ]),
      });
      const adapter: KnowledgeEmbeddingAdapter = {
        embed: vi.fn(async () => embeddingResult()),
      };

      const outcome = await createWorkspaceQueryEmbedding({
        db,
        projectId,
        query: "selected query only",
        selectedSourceIds: [sourceId],
        sourceManifest,
        adapter,
        requestedModel: "embeddinggemma:latest",
        beforeEgress: vi.fn(async () => undefined),
        dependencies: deps,
      });

      expect(outcome.embedding?.profile.chunkingVersion).toBe(chunkingVersion);
      expect(deps.getReadiness).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          profile: expect.objectContaining({ chunkingVersion }),
        }),
      );
    },
  );

  it("uses compatible profiles so selected v1 and v2 sources can coexist", async () => {
    const secondSourceId = "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const deps = dependencies({
      getSourceChunkingVersions: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkingVersion: "knowledge-chunks-v1",
        },
        {
          sourceId: secondSourceId,
          documentVersionId: "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
          chunkingVersion: "structure-aware-utf8-v2",
        },
      ]),
      getReadiness: vi.fn(async (_database, input) => [
        {
          sourceId:
            input.profile.chunkingVersion === "knowledge-chunks-v1"
              ? sourceId
              : secondSourceId,
          documentVersionId:
            input.profile.chunkingVersion === "knowledge-chunks-v1"
              ? versionId
              : "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
          chunkCount: 1,
          embeddedChunkCount: 1,
          status: "ready" as const,
        },
      ]),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };
    const manifest = {
      ...sourceManifest,
      sources: [
        ...sourceManifest.sources,
        {
          documentId: secondSourceId,
          documentVersionId: "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
          documentVersion: 1,
          checksum: "e".repeat(64),
          sourcePermission: "campus_indexer_allowed" as const,
        },
      ],
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "selected query only",
      selectedSourceIds: [sourceId, secondSourceId],
      sourceManifest: manifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress: vi.fn(async () => undefined),
      dependencies: deps,
    });

    expect(outcome.embedding).toMatchObject({
      profile: { chunkingVersion: "knowledge-chunks-v1" },
      compatibleProfiles: [{ chunkingVersion: "structure-aware-utf8-v2" }],
    });
    expect(outcome.reason).toBeNull();
    expect(adapter.embed).toHaveBeenCalledExactlyOnceWith(
      "selected query only",
    );
    expect(outcome.embedding?.queryVector).toEqual(vector);
    expect(deps.getReadiness).toHaveBeenCalledTimes(2);
  });

  it("fails closed before query egress for unsupported chunker profiles", async () => {
    const deps = dependencies({
      getSourceChunkingVersions: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkingVersion: "caller-supplied-v1",
        },
      ]),
    });
    const beforeEgress = vi.fn(async () => undefined);
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "selected query only",
      selectedSourceIds: [sourceId],
      sourceManifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress,
      dependencies: deps,
    });

    expect(outcome).toEqual({
      embedding: null,
      reason: "embedding_chunking_profile_unsupported",
    });
    expect(beforeEgress).not.toHaveBeenCalled();
    expect(adapter.embed).not.toHaveBeenCalled();
    expect(deps.getReadiness).not.toHaveBeenCalled();
  });

  it("keeps a compatible indexed profile when another selected chunker has no embeddings", async () => {
    const secondSourceId = "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const secondVersionId = "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const deps = dependencies({
      getSourceChunkingVersions: vi.fn(async () => [
        {
          sourceId,
          documentVersionId: versionId,
          chunkingVersion: "knowledge-chunks-v1",
        },
        {
          sourceId: secondSourceId,
          documentVersionId: secondVersionId,
          chunkingVersion: "structure-aware-utf8-v2",
        },
      ]),
      getReadiness: vi.fn(async (_database, input) => [
        {
          sourceId:
            input.profile.chunkingVersion === "knowledge-chunks-v1"
              ? sourceId
              : secondSourceId,
          documentVersionId:
            input.profile.chunkingVersion === "knowledge-chunks-v1"
              ? versionId
              : secondVersionId,
          chunkCount: 1,
          embeddedChunkCount:
            input.profile.chunkingVersion === "knowledge-chunks-v1" ? 1 : 0,
          status:
            input.profile.chunkingVersion === "knowledge-chunks-v1"
              ? ("ready" as const)
              : ("not_indexed" as const),
        },
      ]),
    });
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => embeddingResult()),
    };
    const manifest = {
      ...sourceManifest,
      sources: [
        ...sourceManifest.sources,
        {
          documentId: secondSourceId,
          documentVersionId: secondVersionId,
          documentVersion: 1,
          checksum: "e".repeat(64),
          sourcePermission: "campus_indexer_allowed" as const,
        },
      ],
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "selected query only",
      selectedSourceIds: [sourceId, secondSourceId],
      sourceManifest: manifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress: vi.fn(async () => undefined),
      dependencies: deps,
    });

    expect(outcome.embedding?.profile.chunkingVersion).toBe(
      "knowledge-chunks-v1",
    );
    expect(outcome.embedding?.compatibleProfiles).toBeUndefined();
    expect(adapter.embed).toHaveBeenCalledOnce();
    expect(deps.getReadiness).toHaveBeenCalledTimes(2);
  });

  it("rejects a malformed query vector without using it for retrieval", async () => {
    const deps = dependencies();
    const adapter: KnowledgeEmbeddingAdapter = {
      embed: vi.fn(async () => ({ ...embeddingResult(), vector: [1] })),
    };

    const outcome = await createWorkspaceQueryEmbedding({
      db,
      projectId,
      query: "only the user query",
      selectedSourceIds: [sourceId],
      sourceManifest,
      adapter,
      requestedModel: "embeddinggemma:latest",
      beforeEgress: vi.fn(async () => undefined),
      dependencies: deps,
    });

    expect(outcome).toEqual({
      embedding: null,
      reason: "embedding_response_invalid",
    });
    expect(deps.getReadiness).not.toHaveBeenCalled();
  });
});
