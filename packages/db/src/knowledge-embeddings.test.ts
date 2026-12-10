import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  areKnowledgeEmbeddingProfilesCompatible,
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  MAX_KNOWLEDGE_EMBEDDING_SEARCH_PROFILES,
  knowledgeEmbeddingProfileChecksum,
  knowledgeChunkingVersionFromSourceMetadata,
  LEGACY_KNOWLEDGE_CHUNKING_VERSION,
  searchKnowledgeEmbeddings,
  SUPPORTED_KNOWLEDGE_EMBEDDING_CHUNKING_VERSIONS,
  validateKnowledgeEmbeddingVector,
  type KnowledgeEmbeddingReadDatabase,
  type KnowledgeEmbeddingProfileInput,
  type KnowledgeEmbeddingSearchResult,
} from "./knowledge-embeddings.ts";

const profile: KnowledgeEmbeddingProfileInput = {
  provider: "campus_gateway",
  requestedModel: "embeddinggemma:latest",
  observedModel: "embeddinggemma:300m",
  modelDigest: "model-sha256",
  dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
  chunkingVersion: "structure-chunks-v1",
  preprocessingVersion: "plain-v1",
  queryTemplateVersion: "query-v1",
  documentTemplateVersion: "document-v1",
};

describe("knowledge embeddings", () => {
  it("maps old, structure-aware, and caller-supplied source metadata", () => {
    expect(knowledgeChunkingVersionFromSourceMetadata({})).toBe(
      LEGACY_KNOWLEDGE_CHUNKING_VERSION,
    );
    expect(
      knowledgeChunkingVersionFromSourceMetadata({
        promptlabChunking: { version: "knowledge-chunks-v1" },
      }),
    ).toBe(LEGACY_KNOWLEDGE_CHUNKING_VERSION);
    expect(
      knowledgeChunkingVersionFromSourceMetadata({
        promptlabChunking: { version: "structure-aware-utf8-v2" },
      }),
    ).toBe("structure-aware-utf8-v2");
    expect(
      knowledgeChunkingVersionFromSourceMetadata({
        promptlabChunking: { version: "caller-supplied-v1" },
      }),
    ).toBe("caller-supplied-v1");
    expect(
      knowledgeChunkingVersionFromSourceMetadata({
        promptlabChunking: { version: "unknown-chunker" },
      }),
    ).toBeNull();
  });

  it("requires exactly 768 finite, nonzero float32 values", () => {
    const valid = Array.from({ length: 768 }, (_, index) =>
      index === 0 ? 1 : 0,
    );
    expect(validateKnowledgeEmbeddingVector(valid)).toEqual(valid);
    expect(() => validateKnowledgeEmbeddingVector(valid.slice(1))).toThrow(
      /exactly 768 finite numbers/u,
    );
    expect(() =>
      validateKnowledgeEmbeddingVector(
        valid.map((value, index) =>
          index === 20 ? Number.POSITIVE_INFINITY : value,
        ),
      ),
    ).toThrow(/exactly 768 finite numbers/u);
    expect(() => validateKnowledgeEmbeddingVector(Array(768).fill(0))).toThrow(
      /nonzero magnitude/u,
    );
    expect(() =>
      validateKnowledgeEmbeddingVector(Array(768).fill(1e-100)),
    ).toThrow(/nonzero magnitude/u);
  });

  it("classifies malformed query vectors as a closed validation error", () => {
    let error: unknown;
    try {
      validateKnowledgeEmbeddingVector([1]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      name: "KnowledgeEmbeddingError",
      code: "VECTOR_INVALID",
    });
  });

  it("hashes all profile identity fields so same-sized models stay separate", () => {
    const checksum = knowledgeEmbeddingProfileChecksum(profile);
    expect(checksum).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      knowledgeEmbeddingProfileChecksum({
        ...profile,
        requestedModel: "embeddinggemma:stable",
      }),
    ).not.toBe(checksum);
    expect(
      knowledgeEmbeddingProfileChecksum({
        ...profile,
        observedModel: "embeddinggemma:300m-finetuned",
      }),
    ).not.toBe(checksum);
    expect(
      knowledgeEmbeddingProfileChecksum({
        ...profile,
        queryTemplateVersion: "query-v2",
      }),
    ).not.toBe(checksum);
    expect(
      knowledgeEmbeddingProfileChecksum({
        ...profile,
        chunkingVersion: "structure-chunks-v2",
      }),
    ).not.toBe(checksum);
    expect(
      knowledgeEmbeddingProfileChecksum({ ...profile, modelDigest: null }),
    ).not.toBe(checksum);
    expect(() =>
      knowledgeEmbeddingProfileChecksum({ ...profile, dimensions: 384 }),
    ).toThrow(/768 dimensions/u);
  });

  it("allows only the two supported chunking variants to share a query vector", () => {
    const legacyProfile = {
      ...profile,
      chunkingVersion: LEGACY_KNOWLEDGE_CHUNKING_VERSION,
    };
    const structureAwareProfile = {
      ...legacyProfile,
      chunkingVersion: "structure-aware-utf8-v2",
    };

    expect(MAX_KNOWLEDGE_EMBEDDING_SEARCH_PROFILES).toBe(2);
    expect(SUPPORTED_KNOWLEDGE_EMBEDDING_CHUNKING_VERSIONS).toEqual([
      "knowledge-chunks-v1",
      "structure-aware-utf8-v2",
    ]);
    expect(
      areKnowledgeEmbeddingProfilesCompatible([
        legacyProfile,
        structureAwareProfile,
      ]),
    ).toBe(true);
    expect(
      areKnowledgeEmbeddingProfilesCompatible([
        legacyProfile,
        { ...structureAwareProfile, chunkingVersion: "caller-supplied-v1" },
      ]),
    ).toBe(false);
    expect(
      areKnowledgeEmbeddingProfilesCompatible([
        legacyProfile,
        structureAwareProfile,
        { ...structureAwareProfile, chunkingVersion: "third-profile-v1" },
      ]),
    ).toBe(false);
  });

  it.each([
    ["provider", "other-provider"],
    ["requestedModel", "other-requested-model"],
    ["observedModel", "other-observed-model"],
    ["modelDigest", "other-model-digest"],
    ["dimensions", 384],
    ["preprocessingVersion", "other-preprocessing"],
    ["queryTemplateVersion", "other-query-template"],
    ["documentTemplateVersion", "other-document-template"],
  ] as const)(
    "rejects a chunking variant with a different %s",
    (field, value) => {
      const legacyProfile = {
        ...profile,
        chunkingVersion: LEGACY_KNOWLEDGE_CHUNKING_VERSION,
      };
      const structureAwareProfile = {
        ...legacyProfile,
        chunkingVersion: "structure-aware-utf8-v2",
        [field]: value,
      } as KnowledgeEmbeddingProfileInput;

      expect(
        areKnowledgeEmbeddingProfilesCompatible([
          legacyProfile,
          structureAwareProfile,
        ]),
      ).toBe(false);
    },
  );

  it("rejects incompatible profiles before issuing a vector search", async () => {
    const db = {
      select: () => {
        throw new Error("An incompatible profile must not reach the database");
      },
    } as unknown as KnowledgeEmbeddingReadDatabase;
    const legacyProfile = {
      ...profile,
      chunkingVersion: LEGACY_KNOWLEDGE_CHUNKING_VERSION,
    };

    await expect(
      searchKnowledgeEmbeddings(db, {
        projectId: "0ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
        selectedSourceIds: ["1ab1d010-a1bb-4dc8-a520-12b6270fb8b3"],
        profile: legacyProfile,
        compatibleProfiles: [
          {
            ...legacyProfile,
            chunkingVersion: "structure-aware-utf8-v2",
            observedModel: "other-observed-model",
          },
        ],
        queryVector: Array.from({ length: 768 }, (_, index) =>
          index === 0 ? 1 : 0,
        ),
      }),
    ).rejects.toMatchObject({
      name: "KnowledgeEmbeddingError",
      code: "SEARCH_PROFILE_INCOMPATIBLE",
    });
  });

  it("merges compatible profiles with one bounded, version- and scope-checked query", async () => {
    const selectedSourceId = "1ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const unselectedSourceId = "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const legacyProfile = {
      ...profile,
      chunkingVersion: LEGACY_KNOWLEDGE_CHUNKING_VERSION,
    };
    const structureAwareProfile = {
      ...legacyProfile,
      chunkingVersion: "structure-aware-utf8-v2",
    };
    const rows: KnowledgeEmbeddingSearchResult[] = [
      {
        sourceId: selectedSourceId,
        documentId: selectedSourceId,
        documentName: "Structure aware",
        sourceRef: null,
        sourceMetadata: {},
        documentVersionId: "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
        documentVersion: 2,
        chunkId: "chunk-v2",
        chunkChecksum: "b".repeat(64),
        pageNumber: null,
        heading: null,
        content: "Nearest v2 hit",
        sourceChecksum: "c".repeat(64),
        distance: 0.1,
        similarity: 0.9,
      },
      {
        sourceId: selectedSourceId,
        documentId: selectedSourceId,
        documentName: "Legacy",
        sourceRef: null,
        sourceMetadata: {},
        documentVersionId: "2ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
        documentVersion: 1,
        chunkId: "chunk-v1",
        chunkChecksum: "d".repeat(64),
        pageNumber: null,
        heading: null,
        content: "Next v1 hit",
        sourceChecksum: "e".repeat(64),
        distance: 0.2,
        similarity: 0.8,
      },
    ];
    const captured: {
      joins: SQL[];
      where: SQL | null;
      orderBy: SQL[];
      limit: number | null;
    } = { joins: [], where: null, orderBy: [], limit: null };
    const builder = {
      from: () => builder,
      innerJoin: (_table: unknown, condition: SQL) => {
        captured.joins.push(condition);
        return builder;
      },
      where: (condition: SQL) => {
        captured.where = condition;
        return builder;
      },
      orderBy: (...expressions: SQL[]) => {
        captured.orderBy = expressions;
        return builder;
      },
      limit: (value: number) => {
        captured.limit = value;
        return Promise.resolve(rows);
      },
    };
    const db = {
      select: () => builder,
    } as unknown as KnowledgeEmbeddingReadDatabase;

    const result = await searchKnowledgeEmbeddings(db, {
      projectId: "0ab1d010-a1bb-4dc8-a520-12b6270fb8b3",
      selectedSourceIds: [selectedSourceId],
      profile: legacyProfile,
      compatibleProfiles: [structureAwareProfile],
      queryVector: Array.from({ length: 768 }, (_, index) =>
        index === 0 ? 1 : 0,
      ),
      limit: 2,
    });

    const dialect = new PgDialect();
    const compiledPredicates = [
      ...captured.joins,
      ...(captured.where ? [captured.where] : []),
    ].map((condition) => dialect.sqlToQuery(condition));
    const firstJoinSql = dialect.sqlToQuery(captured.joins[0]!).sql;
    const whereSql = captured.where
      ? dialect.sqlToQuery(captured.where).sql
      : "";
    const predicateSql = compiledPredicates.map(({ sql }) => sql).join(" ");
    const predicateParams = compiledPredicates.flatMap(({ params }) => params);
    const orderSql = captured.orderBy.map(
      (expression) => dialect.sqlToQuery(expression).sql,
    );

    expect(result.map((row) => row.chunkId)).toEqual(["chunk-v2", "chunk-v1"]);
    expect(captured.limit).toBe(2);
    expect(captured.orderBy).toHaveLength(6);
    expect(orderSql[1]).toContain('"documents"."id" asc');
    expect(orderSql[2]).toContain('"document_versions"."id" asc');
    expect(orderSql[3]).toContain('"chunks"."ordinal" asc');
    expect(orderSql[5]).toContain('"profile_checksum" asc');
    expect(predicateSql).toContain('"documents"."active_version_id"');
    expect(predicateSql).toContain('"documents"."trust"');
    expect(predicateSql).toContain('"document_versions"."eligible"');
    expect(predicateSql).toContain("promptlabChunking");
    expect(firstJoinSql).not.toContain('"document_versions"."source_metadata"');
    expect(whereSql).toContain('"document_versions"."source_metadata"');
    expect(whereSql).toContain(
      '"knowledge_embedding_profiles"."chunking_version"',
    );
    expect(predicateParams).toContain(selectedSourceId);
    expect(predicateParams).not.toContain(unselectedSourceId);
    expect(predicateParams).toContain(
      knowledgeEmbeddingProfileChecksum(legacyProfile),
    );
    expect(predicateParams).toContain(
      knowledgeEmbeddingProfileChecksum(structureAwareProfile),
    );
  });
});
