import { randomUUID } from "node:crypto";

import {
  createDatabaseClient,
  createKnowledgeSource,
  enqueueGraphBuild,
  getActiveGraphSnapshot,
  graphSnapshotIsCurrent,
  importGraphifyExport,
  previewGraphBuild,
  replaceKnowledgeSource,
  retrieveKnowledgeContext,
  schema,
  type DatabaseClient,
} from "@promptlab/db";
import type {
  ChatCompletionRequestInput,
  ProviderCompletion,
} from "@promptlab/contracts";
import { createCampusVerificationSnapshot } from "@promptlab/providers/campus-verification";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  executeGraphBuild,
  STRUCTURAL_LINK_PREDICATE,
  type GraphBuildRuntime,
} from "./graph-build.ts";

const databaseUrl = process.env.PROMPTLAB_KNOWLEDGE_TEST_DATABASE_URL;
const integrationRequested =
  process.env.PROMPTLAB_KNOWLEDGE_LIFECYCLE_INTEGRATION_TESTS === "1" &&
  Boolean(databaseUrl);
const mockModel = "injected-campus-extractor";
const mockApiKey = "promptlab-integration-mock-key";

interface ExtractionPrompt {
  identity: {
    projectId: string;
    runId: string;
    documentVersionId: string;
    chunkId: string;
    requestedModel: string;
  };
  sourceText: string;
}

function extractFromPrompt(prompt: ExtractionPrompt): string {
  const text = prompt.sourceText;
  const terms: Array<{ localId: string; label: string; type: string }> = [];
  let subjectLabel: string;
  let objectLabel: string;
  let subjectLocalId: string;
  let objectLocalId: string;
  let predicate: string;

  if (text.includes("Service Checkout")) {
    subjectLabel = "Service Checkout";
    objectLabel = "Queue Orders";
    subjectLocalId = "service";
    objectLocalId = "queue";
    predicate = "uses";
    terms.push(
      { localId: subjectLocalId, label: subjectLabel, type: "Component" },
      { localId: objectLocalId, label: objectLabel, type: "Component" },
    );
  } else if (text.includes("Cluster Primary")) {
    subjectLabel = "Queue Orders";
    objectLabel = "Cluster Primary";
    subjectLocalId = "queue";
    objectLocalId = "cluster";
    predicate = "depends_on";
    terms.push(
      { localId: subjectLocalId, label: subjectLabel, type: "Component" },
      { localId: objectLocalId, label: objectLabel, type: "Component" },
    );
  } else if (text.includes("Queue Legacy")) {
    subjectLabel = "Queue Legacy";
    objectLabel = "Worker Group";
    subjectLocalId = "queue";
    objectLocalId = "worker";
    predicate = "owned_by";
    terms.push(
      { localId: subjectLocalId, label: subjectLabel, type: "Component" },
      { localId: objectLocalId, label: objectLabel, type: "Organization" },
    );
  } else {
    const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
    subjectLabel = words.slice(0, 2).join(" ") || "Source Item";
    objectLabel = words.slice(-2).join(" ") || "Related Item";
    subjectLocalId = "subject";
    objectLocalId = "object";
    predicate = "uses";
    terms.push(
      { localId: subjectLocalId, label: subjectLabel, type: "Component" },
      { localId: objectLocalId, label: objectLabel, type: "Component" },
    );
  }

  const entities = terms.map((term) => {
    const spanStart = text.indexOf(term.label);
    return {
      ...term,
      aliases: [],
      quote: text.slice(spanStart, spanStart + term.label.length),
      spanStart,
      spanEnd: spanStart + term.label.length,
    };
  });
  const relationStart = 0;
  return JSON.stringify({
    schemaVersion: "promptlab-graph-extraction-v1",
    ...prompt.identity,
    entities,
    relations: [
      {
        subjectLocalId,
        predicate,
        objectLocalId,
        direction: "directed",
        qualifiers: {
          dateOrVersion: null,
          negated: text.includes("does not") ? true : null,
          modality: null,
          conditions: null,
        },
        quote: text,
        spanStart: relationStart,
        spanEnd: text.length,
      },
    ],
  });
}

function mockCompletion(model: string, text: string): ProviderCompletion {
  const unknown = {
    status: "unknown" as const,
    value: null,
    reason: "injected mock adapter does not report usage",
  };
  return {
    provider: "campus_gateway",
    requestedModel: model,
    responseModel: model,
    responseId: `mock-response-${randomUUID()}`,
    text,
    usage: {
      inputTokens: unknown,
      outputTokens: unknown,
      cacheReadTokens: unknown,
      cacheWriteTokens: unknown,
      completeness: "unknown",
      responseId: null,
      mapperVersion: "injected-mock-v1",
    },
    observedAt: new Date().toISOString(),
  };
}

function mockRuntime(
  options: {
    calls?: { count: number };
    invalidJson?: boolean;
    invalidSourceText?: string;
    apiKey?: string;
    configuredModel?: string | null;
    beforeRespond?: (prompt: ExtractionPrompt) => void | Promise<void>;
  } = {},
): GraphBuildRuntime {
  return {
    apiKey: options.apiKey ?? mockApiKey,
    keyConfigured: true,
    configuredModel:
      options.configuredModel === undefined
        ? mockModel
        : options.configuredModel,
    adapter: {
      async complete(request: ChatCompletionRequestInput) {
        if (options.calls) options.calls.count += 1;
        const message = request.messages.find((item) => item.role === "user");
        if (!message || typeof message.content !== "string") {
          throw new Error("Mock adapter received no extraction request.");
        }
        const prompt = JSON.parse(message.content) as ExtractionPrompt;
        await options.beforeRespond?.(prompt);
        if (
          options.invalidJson ||
          (options.invalidSourceText &&
            prompt.sourceText.includes(options.invalidSourceText))
        ) {
          return mockCompletion(mockModel, "{invalid json");
        }
        return mockCompletion(mockModel, extractFromPrompt(prompt));
      },
    },
  };
}

function mockCapabilitySnapshot() {
  return createCampusVerificationSnapshot(
    mockCompletion(mockModel, "mock verification"),
    {
      apiKey: mockApiKey,
    },
  );
}

describe.skipIf(!integrationRequested)(
  "Graph build and retrieval integration",
  () => {
    let client: DatabaseClient | undefined;
    let projectId: string | undefined;
    let otherProjectId: string | undefined;
    let providerConnectionId: string | undefined;

    beforeAll(async () => {
      const target = new URL(databaseUrl!);
      if (
        !["127.0.0.1", "localhost"].includes(target.hostname) ||
        !/^\d+$/u.test(target.port) ||
        Number(target.port) < 1 ||
        Number(target.port) > 65_535 ||
        !/^\/promptlab_knowledge_test_[a-f0-9]{32}$/iu.test(target.pathname)
      ) {
        throw new Error(
          "Graph integration tests require a UUID-named disposable database on a loopback port.",
        );
      }
      client = createDatabaseClient(databaseUrl!);
      const requiredTables = [
        "chunks",
        "document_versions",
        "documents",
        "graph_active_snapshots",
        "graph_assertion_versions",
        "graph_assertions",
        "graph_builds",
        "graph_entities",
        "graph_evidence",
        "graph_mentions",
        "graph_query_traces",
        "graph_snapshot_assertions",
        "graph_snapshots",
        "model_attempts",
        "outbox",
        "projects",
        "prompt_versions",
        "prompts",
        "provider_connections",
        "run_events",
        "runs",
        "usage_records",
      ];
      const tables = await client.pool.query<{ tablename: string }>(
        `select tablename from pg_tables
       where schemaname = 'public' and tablename = any($1::text[])`,
        [requiredTables],
      );
      const presentTables = new Set(tables.rows.map((row) => row.tablename));
      const missingTables = requiredTables.filter(
        (table) => !presentTables.has(table),
      );
      if (missingTables.length) {
        throw new Error(
          `Disposable graph integration database is missing migrated tables: ${missingTables.join(", ")}.`,
        );
      }

      const suffix = randomUUID();
      const [project] = await client.db
        .insert(schema.projects)
        .values({
          ownerId: `graph-integration-${suffix}`,
          name: `graph-${suffix}`,
        })
        .returning({ id: schema.projects.id });
      const [otherProject] = await client.db
        .insert(schema.projects)
        .values({
          ownerId: `graph-integration-${suffix}`,
          name: `other-${suffix}`,
        })
        .returning({ id: schema.projects.id });
      if (!project || !otherProject) throw new Error("Project setup failed.");
      projectId = project.id;
      otherProjectId = otherProject.id;
      const [connection] = await client.db
        .insert(schema.providerConnections)
        .values({
          projectId: project.id,
          provider: "campus_gateway",
          role: "optimizer",
          authKind: "injected_test_adapter",
          endpointLabel: "mock adapter",
          requestedModel: mockModel,
          connectionStatus: "verified",
          capabilitySnapshot: mockCapabilitySnapshot(),
        })
        .returning({ id: schema.providerConnections.id });
      if (!connection)
        throw new Error("Mock provider connection setup failed.");
      providerConnectionId = connection.id;
    }, 15_000);

    afterAll(async () => {
      if (client && projectId) {
        await client.db
          .delete(schema.projects)
          .where(
            (await import("drizzle-orm")).eq(schema.projects.id, projectId),
          );
      }
      if (client && otherProjectId) {
        await client.db
          .delete(schema.projects)
          .where(
            (await import("drizzle-orm")).eq(
              schema.projects.id,
              otherProjectId,
            ),
          );
      }
      await client?.pool.end();
    });

    it("stores permitted Markdown navigation as typed graph evidence without local-only provider input", async () => {
      if (!client || !projectId || !providerConnectionId) {
        throw new Error("Disposable database setup did not complete.");
      }
      const database = client.db;
      const sourceText =
        "Index Node uses Target Node. See [[notes/Target#Setup|target setup]].";
      const source = await createKnowledgeSource(database, {
        projectId,
        displayName: "Index.md",
        content: sourceText,
        contentType: "text/markdown",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
        vaultLocator: { namespace: "main", path: "notes/Index.md" },
      });
      const target = await createKnowledgeSource(database, {
        projectId,
        displayName: "Target.md",
        content: "Target note content.",
        contentType: "text/markdown",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
        vaultLocator: { namespace: "main", path: "notes/Target.md" },
      });
      const selection = [source.sourceId, target.sourceId];
      const preview = await previewGraphBuild(
        database,
        projectId,
        {
          sourceIds: selection,
          requestedModel: mockModel,
          maxModelCalls: 2,
        },
        { keyConfigured: true, environmentModel: mockModel },
      );
      expect(preview.providerReady).toBe(true);
      expect(
        await graphSnapshotIsCurrent(
          database,
          projectId,
          preview.sourceManifest,
        ),
      ).toBe(true);
      await createKnowledgeSource(database, {
        projectId,
        displayName: "Private.md",
        content: "PRIVATE_ONLY_SENTINEL [[notes/Target]]",
        contentType: "text/markdown",
        sourceKind: "paste",
        permission: "local_only",
        vaultLocator: { namespace: "main", path: "notes/Private.md" },
      });
      expect(
        await graphSnapshotIsCurrent(
          database,
          projectId,
          preview.sourceManifest,
        ),
      ).toBe(false);
      const build = await enqueueGraphBuild(database, {
        projectId,
        sourceIds: selection,
        requestedModel: mockModel,
        maxModelCalls: 2,
        idempotencyKey: `graph-markdown-links-${randomUUID()}`,
        providerConnectionId,
      });
      const calls = { count: 0 };
      const promptSources: string[] = [];
      await executeGraphBuild(
        database,
        { projectId, buildId: build.buildId, runId: build.runId },
        mockRuntime({
          calls,
          beforeRespond: (prompt) => {
            promptSources.push(prompt.sourceText);
          },
        }),
      );
      expect(calls.count).toBe(2);
      expect(promptSources.join("\n")).not.toContain("PRIVATE_ONLY_SENTINEL");

      const { and, eq } = await import("drizzle-orm");
      const [built] = await database
        .select({ state: schema.graphBuilds.state })
        .from(schema.graphBuilds)
        .where(eq(schema.graphBuilds.id, build.buildId));
      expect(built?.state).toBe("active");
      const active = await getActiveGraphSnapshot(database, projectId);
      expect(active?.state).toBe("active");
      if (!active?.snapshotId)
        throw new Error("Markdown graph build did not activate a snapshot.");

      const assertions = await database
        .select({
          id: schema.graphAssertions.id,
          subjectEntityId: schema.graphAssertions.subjectEntityId,
          objectEntityId: schema.graphAssertions.objectEntityId,
          qualifiers: schema.graphAssertions.qualifiers,
          status: schema.graphAssertions.status,
        })
        .from(schema.graphAssertions)
        .where(
          and(
            eq(schema.graphAssertions.projectId, projectId),
            eq(schema.graphAssertions.predicate, STRUCTURAL_LINK_PREDICATE),
          ),
        );
      expect(assertions).toHaveLength(1);
      expect(assertions[0]).toMatchObject({
        status: "extracted_supported",
        qualifiers: {
          relationKind: "structural_navigation",
          linkSyntax: "obsidian",
          namespace: "main",
          sourceDocumentId: source.sourceId,
          sourceDocumentVersionId: source.versionId,
          sourcePath: "notes/Index.md",
          targetDocumentId: target.sourceId,
          targetDocumentVersionId: target.versionId,
          targetPath: "notes/Target.md",
          anchor: "Setup",
        },
      });

      const evidence = await database
        .select({
          documentVersionId: schema.graphEvidence.documentVersionId,
          chunkId: schema.graphEvidence.chunkId,
          quote: schema.graphEvidence.quote,
          spanStart: schema.graphEvidence.spanStart,
          spanEnd: schema.graphEvidence.spanEnd,
          sourceChecksum: schema.graphEvidence.sourceChecksum,
          extractionRunId: schema.graphEvidence.extractionRunId,
        })
        .from(schema.graphEvidence)
        .where(eq(schema.graphEvidence.assertionId, assertions[0]!.id));
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        documentVersionId: source.versionId,
        quote: "[[notes/Target#Setup|target setup]]",
        spanStart: sourceText.indexOf("[["),
        spanEnd: sourceText.indexOf("]]") + 2,
        sourceChecksum: source.checksum,
        extractionRunId: null,
      });

      const membership = await database
        .select({ eligible: schema.graphSnapshotAssertions.eligible })
        .from(schema.graphSnapshotAssertions)
        .where(
          and(
            eq(schema.graphSnapshotAssertions.projectId, projectId),
            eq(schema.graphSnapshotAssertions.snapshotId, active.snapshotId),
            eq(schema.graphSnapshotAssertions.assertionId, assertions[0]!.id),
          ),
        );
      expect(membership).toEqual([{ eligible: true }]);
      expect(
        (
          active.coverage.structuralLinks as {
            statusCounts: { eligible: number };
          }
        ).statusCounts.eligible,
      ).toBe(1);
      const structuralRetrieval = await retrieveKnowledgeContext(database, {
        projectId,
        query: "Index.md Target.md",
        strategy: "graph",
        sourceIds: selection,
      });
      expect(
        structuralRetrieval.paths.some((path) =>
          path.predicates.includes(STRUCTURAL_LINK_PREDICATE),
        ),
        JSON.stringify({
          strategyUsed: structuralRetrieval.strategyUsed,
          fallbackReason: structuralRetrieval.fallbackReason,
          paths: structuralRetrieval.paths,
          clipping: structuralRetrieval.clipping,
        }),
      ).toBe(true);

      const targetRevision = await replaceKnowledgeSource(database, {
        projectId,
        sourceId: target.sourceId,
        displayName: "Target.md",
        content: "Target note version changed after the snapshot.",
        contentType: "text/markdown",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
      });
      expect(targetRevision.version).toBe(target.version + 1);
      expect(
        await graphSnapshotIsCurrent(
          database,
          projectId,
          active.sourceManifest,
        ),
      ).toBe(false);
    }, 30_000);

    it("imports a bound Graphify node-link export into runtime navigation without widening run scope", async () => {
      if (!client || !projectId || !otherProjectId) {
        throw new Error("Disposable database setup did not complete.");
      }
      const database = client.db;
      const { and, eq } = await import("drizzle-orm");
      const callerText = "export function caller() { return callee(); }\n";
      const calleeText = "export function callee() { return 1; }\n";
      const callerSource = await createKnowledgeSource(database, {
        projectId,
        displayName: "a.ts",
        content: callerText,
        contentType: "text/plain",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
      });
      const calleeSource = await createKnowledgeSource(database, {
        projectId,
        displayName: "b.ts",
        content: calleeText,
        contentType: "text/plain",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
      });
      const [callerChunk] = await database
        .select({ id: schema.chunks.id, content: schema.chunks.content })
        .from(schema.chunks)
        .where(
          and(
            eq(schema.chunks.projectId, projectId),
            eq(schema.chunks.documentVersionId, callerSource.versionId),
          ),
        )
        .limit(1);
      const [calleeChunk] = await database
        .select({ id: schema.chunks.id, content: schema.chunks.content })
        .from(schema.chunks)
        .where(
          and(
            eq(schema.chunks.projectId, projectId),
            eq(schema.chunks.documentVersionId, calleeSource.versionId),
          ),
        )
        .limit(1);
      if (!callerChunk || !calleeChunk) {
        throw new Error("Synthetic imported source chunks were not created.");
      }
      const binding = (
        source: typeof callerSource,
        chunk: typeof callerChunk,
        sourceFile: string,
        quote: string,
      ) => {
        const spanStart = chunk.content.indexOf(quote);
        if (spanStart < 0)
          throw new Error("Synthetic source quote was not found.");
        return {
          sourceFile,
          documentId: source.sourceId,
          documentVersionId: source.versionId,
          checksum: source.checksum,
          chunkId: chunk.id,
          spanStart,
          spanEnd: spanStart + quote.length,
        };
      };
      const graphifyImport = {
        graph: {
          directed: false,
          multigraph: false,
          graph: {},
          nodes: [
            {
              id: "src_a_caller",
              label: "caller",
              file_type: "code",
              source_file: "src/a.ts",
              source_location: "L1",
            },
            {
              id: "src_b_callee",
              label: "callee",
              file_type: "code",
              source_file: "src/b.ts",
              source_location: "L1",
            },
          ],
          links: [
            {
              source: "src_a_caller",
              target: "src_b_callee",
              relation: "calls",
              source_file: "src/a.ts",
              source_location: "L1",
              confidence: "EXTRACTED",
              confidence_score: 1,
            },
          ],
        },
        selectedSources: [
          {
            documentId: callerSource.sourceId,
            documentVersionId: callerSource.versionId,
            checksum: callerSource.checksum,
          },
          {
            documentId: calleeSource.sourceId,
            documentVersionId: calleeSource.versionId,
            checksum: calleeSource.checksum,
          },
        ],
        nodeBindings: [
          {
            nodeId: "src_a_caller",
            ...binding(callerSource, callerChunk, "src/a.ts", "caller"),
          },
          {
            nodeId: "src_b_callee",
            ...binding(calleeSource, calleeChunk, "src/b.ts", "callee"),
          },
        ],
        linkBindings: [
          {
            linkIndex: 0,
            ...binding(callerSource, callerChunk, "src/a.ts", "callee()"),
          },
        ],
      };

      const imported = await importGraphifyExport(
        database,
        projectId,
        graphifyImport,
      );
      expect(imported).toMatchObject({
        nodeCount: 2,
        linkCount: 1,
        eligibleLinkCount: 1,
        needsReviewLinkCount: 0,
      });
      const active = await getActiveGraphSnapshot(database, projectId);
      expect(active?.snapshotId).toBe(imported.snapshotId);
      expect(active?.state).toBe("active");
      expect(
        await graphSnapshotIsCurrent(
          database,
          projectId,
          active?.sourceManifest,
        ),
      ).toBe(true);

      const assertions = await database
        .select({
          id: schema.graphAssertions.id,
          status: schema.graphAssertions.status,
          direction: schema.graphAssertions.direction,
          qualifiers: schema.graphAssertions.qualifiers,
        })
        .from(schema.graphAssertions)
        .where(
          and(
            eq(schema.graphAssertions.projectId, projectId),
            eq(schema.graphAssertions.predicate, STRUCTURAL_LINK_PREDICATE),
          ),
        );
      const graphifyAssertions = assertions.filter(
        (row) =>
          row.qualifiers.namespace === "graphify" &&
          row.qualifiers.graphifyImportKey === imported.importKey,
      );
      expect(graphifyAssertions).toHaveLength(1);
      expect(graphifyAssertions[0]).toMatchObject({
        status: "extracted_supported",
        direction: "undirected",
        qualifiers: {
          relationKind: "structural_navigation",
          namespace: "graphify",
          graphifyRelation: "calls",
          sourceDocumentVersionId: callerSource.versionId,
          targetDocumentVersionId: calleeSource.versionId,
        },
      });
      const evidence = await database
        .select({
          documentVersionId: schema.graphEvidence.documentVersionId,
          chunkId: schema.graphEvidence.chunkId,
          quote: schema.graphEvidence.quote,
          sourceChecksum: schema.graphEvidence.sourceChecksum,
        })
        .from(schema.graphEvidence)
        .where(eq(schema.graphEvidence.assertionId, graphifyAssertions[0]!.id));
      expect(evidence).toEqual([
        {
          documentVersionId: callerSource.versionId,
          chunkId: callerChunk.id,
          quote: "callee()",
          sourceChecksum: callerSource.checksum,
        },
      ]);

      const inScope = await retrieveKnowledgeContext(database, {
        projectId,
        query: "caller callee",
        strategy: "graph",
        sourceIds: [callerSource.sourceId, calleeSource.sourceId],
      });
      expect(inScope.strategyUsed).toBe("graph");
      expect(
        inScope.paths.some((path) =>
          path.predicates.includes(STRUCTURAL_LINK_PREDICATE),
        ),
      ).toBe(true);
      const narrowedScope = await retrieveKnowledgeContext(database, {
        projectId,
        query: "caller callee",
        strategy: "graph",
        sourceIds: [callerSource.sourceId],
      });
      expect(narrowedScope.strategyUsed).toBe("lexical");
      expect(narrowedScope.paths).toHaveLength(0);

      const reimported = await importGraphifyExport(
        database,
        projectId,
        graphifyImport,
      );
      expect(reimported.snapshotId).not.toBe(imported.snapshotId);
      const current = await getActiveGraphSnapshot(database, projectId);
      expect(current?.snapshotId).toBe(reimported.snapshotId);
      const activeMembers = await database
        .select({
          assertionId: schema.graphSnapshotAssertions.assertionId,
          qualifiers: schema.graphAssertionVersions.qualifiers,
        })
        .from(schema.graphSnapshotAssertions)
        .innerJoin(
          schema.graphAssertionVersions,
          and(
            eq(
              schema.graphAssertionVersions.projectId,
              schema.graphSnapshotAssertions.projectId,
            ),
            eq(
              schema.graphAssertionVersions.assertionId,
              schema.graphSnapshotAssertions.assertionId,
            ),
            eq(
              schema.graphAssertionVersions.id,
              schema.graphSnapshotAssertions.assertionVersionId,
            ),
          ),
        )
        .where(
          and(
            eq(schema.graphSnapshotAssertions.projectId, projectId),
            eq(
              schema.graphSnapshotAssertions.snapshotId,
              reimported.snapshotId,
            ),
          ),
        );
      expect(
        activeMembers.filter(
          (member) =>
            member.qualifiers.namespace === "graphify" &&
            member.qualifiers.graphifyImportKey === imported.importKey,
        ),
      ).toHaveLength(1);

      await expect(
        importGraphifyExport(database, otherProjectId, graphifyImport),
      ).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND", status: 404 });

      const staleSource = await createKnowledgeSource(database, {
        projectId,
        displayName: "stale.ts",
        content: "export function oldName() {}\n",
        contentType: "text/plain",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
      });
      const [staleChunk] = await database
        .select({ id: schema.chunks.id, content: schema.chunks.content })
        .from(schema.chunks)
        .where(eq(schema.chunks.documentVersionId, staleSource.versionId))
        .limit(1);
      if (!staleChunk) throw new Error("Stale fixture chunk was not created.");
      const staleImport = {
        graph: {
          directed: false,
          multigraph: false,
          graph: {},
          nodes: [
            {
              id: "src_stale_oldname",
              label: "oldName",
              file_type: "code",
              source_file: "src/stale.ts",
              source_location: "L1",
            },
          ],
          links: [],
        },
        selectedSources: [
          {
            documentId: staleSource.sourceId,
            documentVersionId: staleSource.versionId,
            checksum: staleSource.checksum,
          },
        ],
        nodeBindings: [
          {
            nodeId: "src_stale_oldname",
            ...binding(staleSource, staleChunk, "src/stale.ts", "oldName"),
          },
        ],
        linkBindings: [],
      };
      await replaceKnowledgeSource(database, {
        projectId,
        sourceId: staleSource.sourceId,
        displayName: "stale.ts",
        content: "export function newName() {}\n",
        contentType: "text/plain",
        sourceKind: "paste",
        permission: "campus_indexer_allowed",
      });
      await expect(
        importGraphifyExport(database, projectId, staleImport),
      ).rejects.toMatchObject({ code: "SOURCE_VERSION_STALE", status: 409 });
    }, 30_000);
  },
);
