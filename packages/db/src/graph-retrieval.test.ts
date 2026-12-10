import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  GRAPH_RETRIEVAL_HARD_BOUNDS,
  currentCampusRetrievalEvidence,
  expandAdjacentKnowledgeEvidence,
  findBoundedGraphPaths,
  retrieveKnowledgeContext,
  resolveGraphSeeds,
  type GraphEdge,
  type RetrievalEvidence,
} from "./graph-retrieval.js";
import { schema, type Database } from "./index.js";

const projectId = "0ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const sourceId = "1ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const versionId = "2ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const secondSourceId = "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
const secondVersionId = "4ab1d010-a1bb-4dc8-a520-12b6270fb8b3";

function fakeLexicalRetrievalDatabase(
  lexicalRows: Array<Record<string, unknown>>,
  vectorRows: Array<Record<string, unknown>> = [],
  additionalSourceRows: Array<Record<string, unknown>> = [],
) {
  const retrievalSelectionLimits: number[] = [];
  const sourceScopeSelectionLimits: number[] = [];
  const sourceRows = [
    {
      documentId: sourceId,
      activeVersionId: versionId,
      deletedAt: null,
      permission: "campus_indexer_allowed",
      documentVersionId: versionId,
      documentVersion: 1,
      checksum: "a".repeat(64),
      eligible: true,
    },
    ...additionalSourceRows,
  ];

  const tx = {
    execute: async () => undefined,
    select: () => {
      let baseTable: unknown;
      let baseTableName: string | undefined;
      let rowLimit: number | undefined;
      const builder: Record<string, unknown> & {
        then: (
          resolve: (value: unknown[]) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise<unknown>;
      } = {
        from(table: unknown) {
          baseTable = table;
          baseTableName = getTableName(table as typeof schema.documents);
          return builder;
        },
        leftJoin() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit(value: number) {
          rowLimit = value;
          if (baseTableName === getTableName(schema.documents)) {
            sourceScopeSelectionLimits.push(value);
          } else if (
            baseTableName === getTableName(schema.chunks) ||
            baseTableName === getTableName(schema.knowledgeChunkEmbeddings)
          ) {
            retrievalSelectionLimits.push(value);
          }
          return builder;
        },
        then(resolve, reject) {
          const rows =
            baseTable === schema.documents
              ? sourceRows
              : baseTable === schema.chunks
                ? lexicalRows.slice(0, rowLimit ?? lexicalRows.length)
                : baseTable === schema.knowledgeChunkEmbeddings
                  ? vectorRows.slice(0, rowLimit ?? vectorRows.length)
                  : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return builder;
    },
    insert: () => ({
      values: () => ({
        returning: async () => [{ id: "3ab1d010-a1bb-4dc8-a520-12b6270fb8b3" }],
      }),
    }),
  };
  const db = {
    select: tx.select,
    transaction: (callback: (transaction: typeof tx) => Promise<unknown>) =>
      callback(tx),
  } as unknown as Database;

  return { db, retrievalSelectionLimits, sourceScopeSelectionLimits };
}

function lexicalRow(
  id: string,
  content: string,
  ranking = 1,
  overrides: Record<string, unknown> = {},
) {
  return {
    chunkId: id,
    documentId: sourceId,
    activeVersionId: versionId,
    deletedAt: null,
    versionId,
    eligible: true,
    documentName: "Queue design notes",
    sourceRef: null,
    sourceMetadata: {},
    documentVersionId: versionId,
    documentVersion: 1,
    pageNumber: null,
    heading: null,
    content,
    checksum: "a".repeat(64),
    ranking,
    ...overrides,
  };
}

function vectorRow(id: string, content: string) {
  return {
    sourceId,
    documentId: sourceId,
    documentName: "Queue design notes",
    sourceRef: null,
    sourceMetadata: {},
    documentVersionId: versionId,
    documentVersion: 1,
    chunkId: id,
    chunkChecksum: "b".repeat(64),
    pageNumber: null,
    heading: null,
    content,
    sourceChecksum: "a".repeat(64),
    distance: 0.1,
    similarity: 0.9,
  };
}

function sourceScopeRow(
  input: {
    documentId?: string;
    documentVersionId?: string;
    documentVersion?: number;
    checksum?: string;
    permission?: string;
  } = {},
) {
  const documentId = input.documentId ?? sourceId;
  const documentVersionId = input.documentVersionId ?? versionId;
  return {
    documentId,
    activeVersionId: documentVersionId,
    deletedAt: null,
    permission: input.permission ?? "campus_indexer_allowed",
    documentVersionId,
    documentVersion: input.documentVersion ?? 1,
    checksum: input.checksum ?? "a".repeat(64),
    eligible: true,
  };
}

function fakeAdjacentEvidenceDatabase(input: {
  sourceRows: Array<Record<string, unknown>>;
  seedRows: Array<Record<string, unknown>>;
  neighborRows: Array<Record<string, unknown>>;
}) {
  let chunkSelections = 0;
  const tx = {
    execute: async () => undefined,
    select: () => {
      let baseTable: unknown;
      let baseTableName: string | undefined;
      const builder: Record<string, unknown> & {
        then: (
          resolve: (value: unknown[]) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise<unknown>;
      } = {
        from(table: unknown) {
          baseTable = table;
          baseTableName = getTableName(table as typeof schema.documents);
          return builder;
        },
        leftJoin() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit() {
          return builder;
        },
        then(resolve, reject) {
          let rows: Array<Record<string, unknown>> = [];
          if (baseTableName === getTableName(schema.documents)) {
            rows = input.sourceRows;
          } else if (baseTableName === getTableName(schema.chunks)) {
            rows =
              chunkSelections++ === 0 ? input.seedRows : input.neighborRows;
          }
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  const db = {
    select: tx.select,
    transaction: (callback: (transaction: typeof tx) => Promise<unknown>) =>
      callback(tx),
  } as unknown as Database;
  return { db };
}

function retrievalEvidence(
  chunkId: string,
  content: string,
  overrides: Partial<RetrievalEvidence> = {},
): RetrievalEvidence {
  return {
    id: chunkId,
    kind: "chunk",
    quote: content,
    documentId: sourceId,
    documentName: "Queue design notes",
    sourceRef: null,
    sourceMetadata: {},
    documentVersionId: versionId,
    documentVersion: 1,
    chunkId,
    pageNumber: 1,
    heading: "Queue · lines 2-3",
    chunkContent: content,
    sourceChecksum: "a".repeat(64),
    ...overrides,
  };
}

function edge(
  id: string,
  subjectId: string,
  subjectLabel: string,
  objectId: string,
  objectLabel: string,
  types: { subject?: string; object?: string } = {},
): GraphEdge {
  return {
    assertionId: `assertion-${id}`,
    assertionVersionId: `version-${id}`,
    subjectId,
    subjectLabel,
    subjectType: types.subject ?? "Component",
    subjectAliases: [],
    predicate: "uses",
    objectId,
    objectLabel,
    objectType: types.object ?? "Component",
    objectAliases: [],
    direction: "directed",
    qualifiers: {},
    evidence: [],
  };
}

describe("bounded graph traversal", () => {
  it("follows directed edges and skips cycles", () => {
    const paths = findBoundedGraphPaths({
      query: "Service Alpha Queue Beta",
      edges: [
        edge("ab", "a", "Service Alpha", "b", "Queue Beta"),
        edge("ba", "b", "Queue Beta", "a", "Service Alpha"),
      ],
      seedIds: ["a"],
      bounds: { maxHops: 2 },
    });

    expect(paths.paths.map((path) => path.entityIds)).toEqual([["a", "b"]]);
    expect(paths.clipping.cycleSkips).toBe(1);
    expect(
      findBoundedGraphPaths({
        query: "Service Alpha Queue Beta",
        edges: [edge("ab", "a", "Service Alpha", "b", "Queue Beta")],
        seedIds: ["b"],
        bounds: { maxHops: 2 },
      }).paths,
    ).toHaveLength(0);
  });

  it("caps neighbors and visited nodes for each bounded expansion", () => {
    const result = findBoundedGraphPaths({
      query: "Service Alpha Queue Beta Queue Gamma Queue Delta",
      edges: [
        edge("ab", "a", "Service Alpha", "b", "Queue Beta"),
        edge("ac", "a", "Service Alpha", "c", "Queue Gamma"),
        edge("ad", "a", "Service Alpha", "d", "Queue Delta"),
      ],
      seedIds: ["a"],
      bounds: { maxHops: 1, maxNeighborsPerExpansion: 1, maxNodes: 1 },
    });

    expect(result.paths).toHaveLength(0);
    expect(result.clipping.neighborClips).toBe(2);
    expect(result.clipping.nodeClips).toBe(1);
  });

  it("caps seed count at two and path depth at two hops", () => {
    const result = findBoundedGraphPaths({
      query: "Seed Alpha Middle Target Seed Beta Seed Gamma",
      edges: [
        edge("a1", "seed-a", "Seed Alpha", "middle-a", "Middle Alpha"),
        edge("a2", "middle-a", "Middle Alpha", "target-a", "Target Alpha"),
        edge("a3", "target-a", "Target Alpha", "overflow-a", "Overflow Alpha"),
        edge("b1", "seed-b", "Seed Beta", "middle-b", "Middle Beta"),
        edge("b2", "middle-b", "Middle Beta", "target-b", "Target Beta"),
        edge("c1", "seed-c", "Seed Gamma", "target-c", "Target Gamma"),
      ],
      seedIds: ["seed-a", "seed-b", "seed-c"],
      bounds: {
        maxHops: GRAPH_RETRIEVAL_HARD_BOUNDS.maxHops + 1,
        maxNeighborsPerExpansion:
          GRAPH_RETRIEVAL_HARD_BOUNDS.maxNeighborsPerExpansion + 1,
        maxNodes: GRAPH_RETRIEVAL_HARD_BOUNDS.maxNodes + 1,
        maxEdges: GRAPH_RETRIEVAL_HARD_BOUNDS.maxEdges + 1,
        maxPaths: GRAPH_RETRIEVAL_HARD_BOUNDS.maxPaths + 1,
      },
    });

    expect(result.paths.every((path) => path.seedId !== "seed-c")).toBe(true);
    expect(
      Math.max(...result.paths.map((path) => path.edgeIds.length)),
    ).toBeLessThanOrEqual(2);
  });

  it("caps each expansion at twenty neighbors", () => {
    const result = findBoundedGraphPaths({
      query: "Root Alpha Node",
      edges: Array.from({ length: 21 }, (_, index) =>
        edge(
          `root-${index}`,
          "root",
          "Root Alpha",
          `node-${index}`,
          `Node ${index}`,
        ),
      ),
      seedIds: ["root"],
      bounds: {
        maxNeighborsPerExpansion:
          GRAPH_RETRIEVAL_HARD_BOUNDS.maxNeighborsPerExpansion + 1,
      },
    });

    expect(result.clipping.neighborClips).toBe(1);
  });

  it("caps the traversal at thirty visited nodes", () => {
    const firstHop = Array.from({ length: 20 }, (_, index) =>
      edge(
        `root-middle-${index}`,
        "root",
        "Root Alpha",
        `middle-${index}`,
        `Middle ${index}`,
      ),
    );
    const secondHop = Array.from({ length: 20 }, (_, index) =>
      edge(
        `middle-target-${index}`,
        `middle-${index}`,
        `Middle ${index}`,
        `target-${index}`,
        `Target ${index}`,
      ),
    );
    const result = findBoundedGraphPaths({
      query: "Root Alpha Middle Target",
      edges: [...firstHop, ...secondHop],
      seedIds: ["root"],
      bounds: { maxNodes: GRAPH_RETRIEVAL_HARD_BOUNDS.maxNodes + 1 },
    });

    expect(result.clipping.visitedNodes).toBe(30);
    expect(result.clipping.nodeClips).toBeGreaterThan(0);
  });

  it("caps traversal at sixty unique edges", () => {
    const middleIds = Array.from(
      { length: 20 },
      (_, index) => `middle-${index}`,
    );
    const firstHop = middleIds.map((middleId, index) =>
      edge(`root-${index}`, "root", "Root Alpha", middleId, `Middle ${index}`),
    );
    const secondHop = middleIds.flatMap((subjectId, subjectIndex) =>
      middleIds.flatMap((objectId, objectIndex) =>
        subjectIndex === objectIndex
          ? []
          : [
              edge(
                `middle-${subjectIndex}-${objectIndex}`,
                subjectId,
                `Middle ${subjectIndex}`,
                objectId,
                `Middle ${objectIndex}`,
              ),
            ],
      ),
    );
    const result = findBoundedGraphPaths({
      query: "Root Alpha Middle",
      edges: [...firstHop, ...secondHop],
      seedIds: ["root"],
      bounds: { maxEdges: GRAPH_RETRIEVAL_HARD_BOUNDS.maxEdges + 1 },
    });

    expect(result.clipping.visitedEdges).toBe(60);
    expect(result.clipping.edgeClips).toBeGreaterThan(0);
  });

  it("returns no more than three graph paths", () => {
    const result = findBoundedGraphPaths({
      query: "Root Alpha Leaf",
      edges: Array.from({ length: 4 }, (_, index) =>
        edge(
          `root-leaf-${index}`,
          "root",
          "Root Alpha",
          `leaf-${index}`,
          `Leaf ${index}`,
        ),
      ),
      seedIds: ["root"],
      bounds: { maxPaths: GRAPH_RETRIEVAL_HARD_BOUNDS.maxPaths + 1 },
    });

    expect(result.paths).toHaveLength(3);
    expect(result.clipping.pathLimitApplied).toBe(true);
  });

  it("refuses ambiguous same-name candidates across entity types", () => {
    const result = resolveGraphSeeds("Queue", [
      edge("one", "component", "Queue", "other", "Order Store"),
      edge("two", "organization", "Queue", "other-two", "Inventory", {
        subject: "Organization",
      }),
    ]);

    expect(result.seeds).toEqual([]);
    expect(result.ambiguousLabels).toContain("Queue");
  });
});

describe("bounded lexical retrieval", () => {
  it("keeps the lexical candidate pool separate from the final evidence limit", async () => {
    const { db, retrievalSelectionLimits, sourceScopeSelectionLimits } =
      fakeLexicalRetrievalDatabase([
        lexicalRow("chunk-a", "Queue order starts with the oldest item.", 3),
        lexicalRow("chunk-b", "The consumer acknowledges an item.", 2),
        lexicalRow("chunk-c", "Retries retain the original sequence.", 1),
      ]);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "lexical",
      sourceIds: [sourceId],
      maxEvidenceItems: 2,
    });

    expect(retrievalSelectionLimits).toEqual([600]);
    expect(sourceScopeSelectionLimits).toEqual([1]);
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "chunk-a",
      "chunk-b",
    ]);
    expect(result.packedContext).toContain("chunk-a");
    expect(result.packedContext).toContain("chunk-b");
    expect(result.packedContext).not.toContain("chunk-c");
    expect(result.clipping).toMatchObject({
      maxEvidenceItems: 2,
      requestedMaxEvidenceItems: 2,
      lexicalCandidatePoolLimit: 600,
    });
  });

  it("preserves the existing SQL scan and evidence defaults when omitted", async () => {
    const { db, retrievalSelectionLimits } = fakeLexicalRetrievalDatabase([
      lexicalRow("chunk-a", "Queue order starts with the oldest item.", 3),
      lexicalRow("chunk-b", "The consumer acknowledges an item.", 2),
      lexicalRow("chunk-c", "Retries retain the original sequence.", 1),
    ]);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "lexical",
      sourceIds: [sourceId],
    });

    expect(retrievalSelectionLimits).toEqual([600]);
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "chunk-a",
      "chunk-b",
      "chunk-c",
    ]);
    expect(result.clipping).toMatchObject({ maxEvidenceItems: 12 });
  });

  it("clamps direct database requests at the 20-item evidence ceiling", async () => {
    const candidates = Array.from({ length: 22 }, (_, index) =>
      lexicalRow(
        `chunk-${String(index).padStart(2, "0")}`,
        `Queue order candidate ${index}.`,
        22 - index,
      ),
    );
    const { db, retrievalSelectionLimits } =
      fakeLexicalRetrievalDatabase(candidates);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "lexical",
      sourceIds: [sourceId],
      maxEvidenceItems: 99,
    });

    expect(retrievalSelectionLimits).toEqual([600]);
    expect(result.evidence).toHaveLength(20);
    expect(result.clipping).toMatchObject({
      maxEvidenceItems: 20,
      requestedMaxEvidenceItems: 99,
    });
    await expect(
      currentCampusRetrievalEvidence(db, projectId, result.evidence),
    ).resolves.toBe(true);
    await expect(
      currentCampusRetrievalEvidence(db, projectId, [
        ...result.evidence,
        result.evidence[0]!,
      ]),
    ).resolves.toBe(false);
  });

  it("uses a bounded look-ahead to report extra full-context evidence", async () => {
    const { db, retrievalSelectionLimits } = fakeLexicalRetrievalDatabase([
      lexicalRow("chunk-a", "Queue order starts with the oldest item.", 3),
      lexicalRow("chunk-b", "The consumer acknowledges an item.", 2),
      lexicalRow("chunk-c", "Retries retain the original sequence.", 1),
    ]);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "full_context",
      sourceIds: [sourceId],
      maxEvidenceItems: 2,
    });

    expect(retrievalSelectionLimits).toEqual([3]);
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "chunk-a",
      "chunk-b",
    ]);
    expect(result.clipping).toMatchObject({
      fullContextSelectionLimit: 2,
      fullContextHits: 3,
      clippedByEvidenceLimit: 1,
    });
  });

  it("does not report more full-context evidence when the bounded result is exact", async () => {
    const { db, retrievalSelectionLimits } = fakeLexicalRetrievalDatabase([
      lexicalRow("chunk-a", "Queue order starts with the oldest item.", 2),
      lexicalRow("chunk-b", "The consumer acknowledges an item.", 1),
    ]);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "full_context",
      sourceIds: [sourceId],
      maxEvidenceItems: 2,
    });

    expect(retrievalSelectionLimits).toEqual([3]);
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "chunk-a",
      "chunk-b",
    ]);
    expect(result.clipping).toMatchObject({
      fullContextSelectionLimit: 2,
      fullContextHits: 2,
      clippedByEvidenceLimit: 0,
    });
  });

  it("keeps the full hybrid candidate pools so a later fused candidate can win", async () => {
    const laterCandidateId = "z-later-fused-candidate";
    const firstVectorCandidateId = "a-first-vector-candidate";
    const { db, retrievalSelectionLimits } = fakeLexicalRetrievalDatabase(
      [lexicalRow(laterCandidateId, "Queue order is established here.", 3)],
      [
        vectorRow(firstVectorCandidateId, "An early vector match."),
        vectorRow(laterCandidateId, "Queue order is established here."),
      ],
    );

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "hybrid",
      sourceIds: [sourceId],
      maxEvidenceItems: 1,
      embedding: {
        profile: {
          provider: "campus_gateway",
          requestedModel: "embedding-model",
          observedModel: "embedding-model",
          dimensions: 768,
          chunkingVersion: "knowledge-chunks-v1",
          preprocessingVersion: "test-v1",
          queryTemplateVersion: "test-v1",
          documentTemplateVersion: "test-v1",
        },
        compatibleProfiles: [
          {
            provider: "campus_gateway",
            requestedModel: "embedding-model",
            observedModel: "embedding-model",
            dimensions: 768,
            chunkingVersion: "structure-aware-utf8-v2",
            preprocessingVersion: "test-v1",
            queryTemplateVersion: "test-v1",
            documentTemplateVersion: "test-v1",
          },
        ],
        queryVector: Array.from({ length: 768 }, (_, index) =>
          index === 0 ? 1 : 0,
        ),
      },
    });

    expect(retrievalSelectionLimits).toEqual([600, 100]);
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      laterCandidateId,
    ]);
    expect(result.clipping).toMatchObject({
      maxEvidenceItems: 1,
      lexicalCandidatePoolLimit: 600,
      vectorCandidatePoolLimit: 100,
      vectorHits: 2,
      fusedHits: 2,
    });
  });

  it("falls back to lexical retrieval when chunker profiles have different identities", async () => {
    const { db, retrievalSelectionLimits } = fakeLexicalRetrievalDatabase([
      lexicalRow(
        "selected-lexical-hit",
        "Queue order starts with this selected fact.",
        1,
      ),
    ]);

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "queue order",
      strategy: "hybrid",
      sourceIds: [sourceId],
      maxEvidenceItems: 2,
      embedding: {
        profile: {
          provider: "campus_gateway",
          requestedModel: "embedding-model",
          observedModel: "embedding-model",
          dimensions: 768,
          chunkingVersion: "knowledge-chunks-v1",
          preprocessingVersion: "plain-v1",
          queryTemplateVersion: "query-v1",
          documentTemplateVersion: "document-v1",
        },
        compatibleProfiles: [
          {
            provider: "campus_gateway",
            requestedModel: "embedding-model",
            observedModel: "different-observed-model",
            dimensions: 768,
            chunkingVersion: "structure-aware-utf8-v2",
            preprocessingVersion: "plain-v1",
            queryTemplateVersion: "query-v1",
            documentTemplateVersion: "document-v1",
          },
        ],
        queryVector: Array.from({ length: 768 }, (_, index) =>
          index === 0 ? 1 : 0,
        ),
      },
    });

    expect(result.strategyUsed).toBe("lexical");
    expect(result.fallbackReason).toBe(
      "hybrid_embedding_profiles_incompatible",
    );
    expect(result.clipping).toMatchObject({
      retrievalMethod: "lexical_fallback",
      vectorHits: 0,
    });
    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "selected-lexical-hit",
    ]);
    expect(retrievalSelectionLimits).toEqual([600]);
  });

  it("deduplicates only same-version same-location spans and preserves conflicts", async () => {
    const sharedFact =
      "Layanan A menyimpan status antrean setelah pekerja dimulai kembali.";
    const secondScope = sourceScopeRow({
      documentId: secondSourceId,
      documentVersionId: secondVersionId,
      checksum: "b".repeat(64),
    });
    const { db } = fakeLexicalRetrievalDatabase(
      [
        lexicalRow("duplicate-primary", sharedFact, 5, {
          heading: "Operasional · lines 2-3",
        }),
        lexicalRow(
          "duplicate-lower-rank",
          "LAYANAN A menyimpan status antrean setelah pekerja dimulai kembali!",
          4,
          { heading: "Operasional · lines 4-5" },
        ),
        lexicalRow(
          "negated-conflict",
          "Layanan A tidak menyimpan status antrean setelah pekerja dimulai kembali.",
          3,
          { heading: "Operasional · lines 6-7" },
        ),
        lexicalRow("other-document", sharedFact, 2, {
          documentId: secondSourceId,
          documentVersionId: secondVersionId,
          documentName: "Catatan layanan B",
          checksum: "b".repeat(64),
          heading: "Operasional · lines 2-3",
        }),
        lexicalRow("other-page", sharedFact, 1, {
          pageNumber: 2,
          heading: "Operasional · lines 20-21",
        }),
      ],
      [],
      [secondScope],
    );

    const result = await retrieveKnowledgeContext(db, {
      projectId,
      query: "status antrean",
      strategy: "lexical",
      sourceIds: [sourceId, secondSourceId],
      maxEvidenceItems: 6,
    });

    expect(result.evidence.map((item) => item.chunkId)).toEqual([
      "duplicate-primary",
      "negated-conflict",
      "other-document",
      "other-page",
    ]);
    expect(result.evidence[1]?.chunkContent).toContain("tidak menyimpan");
    expect(result.evidence[0]?.heading).toContain("lines 2-3");
    expect(result.packedContext).toContain("Location: Operasional");
    expect(result.clipping).toMatchObject({ duplicateChunksRemoved: 1 });
  });
});

describe("opt-in adjacent knowledge evidence expansion", () => {
  const checksum = "a".repeat(64);
  const sourceManifest = [
    {
      documentId: sourceId,
      documentVersionId: versionId,
      documentVersion: 1,
      checksum,
      sourcePermission: "campus_indexer_allowed" as const,
    },
  ];

  it("adds same-version neighbors under evidence and UTF-8 byte bounds", async () => {
    const seed = retrievalEvidence("seed", "seed");
    const baseRow = {
      documentId: sourceId,
      documentName: "Queue design notes",
      sourceRef: null,
      sourceMetadata: {},
      documentVersionId: versionId,
      documentVersion: 1,
      checksum,
      pageNumber: 1,
    };
    const { db } = fakeAdjacentEvidenceDatabase({
      sourceRows: [sourceScopeRow()],
      seedRows: [
        {
          ...baseRow,
          chunkId: "seed",
          ordinal: 1,
          heading: "Queue · lines 2-2",
          content: "seed",
        },
      ],
      neighborRows: [
        {
          ...baseRow,
          chunkId: "previous",
          ordinal: 0,
          heading: "Queue · lines 1-1",
          content: "p".repeat(40),
        },
        {
          ...baseRow,
          chunkId: "next",
          ordinal: 2,
          heading: "Queue · lines 3-3",
          content: "n".repeat(20),
        },
      ],
    });

    const result = await expandAdjacentKnowledgeEvidence(db, {
      projectId,
      sourceIds: [sourceId],
      sourceManifest,
      evidence: [seed],
      maxNeighborsPerEvidence: 2,
      maxTotalEvidence: 3,
      maxTotalUtf8Bytes: 50,
    });

    expect(result.evidence.map((item) => item.chunkId)).toEqual(["next"]);
    expect(result.evidence[0]).toMatchObject({
      documentVersionId: versionId,
      pageNumber: 1,
      heading: "Queue · lines 3-3",
    });
    expect(result.clipping).toMatchObject({
      expandedChunkCount: 1,
      maxTotalEvidence: 3,
      maxTotalUtf8Bytes: 50,
      clippedByUtf8Bytes: 1,
    });
  });

  it("rejects expansion after the frozen source version changes", async () => {
    const newerVersion = "5ab1d010-a1bb-4dc8-a520-12b6270fb8b3";
    const { db } = fakeAdjacentEvidenceDatabase({
      sourceRows: [
        sourceScopeRow({
          documentVersionId: newerVersion,
          documentVersion: 2,
          checksum: "c".repeat(64),
        }),
      ],
      seedRows: [],
      neighborRows: [],
    });

    await expect(
      expandAdjacentKnowledgeEvidence(db, {
        projectId,
        sourceIds: [sourceId],
        sourceManifest,
        evidence: [retrievalEvidence("seed", "seed")],
      }),
    ).rejects.toThrow("WORKSPACE_SOURCE_MANIFEST_CHANGED");
  });

  it("does not expand local_only sources through the campus retrieval path", async () => {
    const { db } = fakeAdjacentEvidenceDatabase({
      sourceRows: [sourceScopeRow({ permission: "local_only" })],
      seedRows: [],
      neighborRows: [],
    });

    await expect(
      expandAdjacentKnowledgeEvidence(db, {
        projectId,
        sourceIds: [sourceId],
        evidence: [retrievalEvidence("seed", "seed")],
      }),
    ).rejects.toThrow("WORKSPACE_SOURCE_PERMISSION_NOT_GRANTED");
  });
});
