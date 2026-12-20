import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe } from "vitest";

import {
  type FrozenKnowledgeSourceText,
  type KnowledgeCitation,
  type KnowledgeCostAmount,
  type KnowledgeEvidenceIdentity,
  type KnowledgeGoldAnnotations,
  type KnowledgeRuntimeCostBreakdown,
} from "./knowledge-evaluation.js";
import {
  KNOWLEDGE_INTEGRATION_IDENTITIES,
  type KnowledgeIntegrationFixtureCase,
} from "../fixtures/knowledge-integration/cases.js";
import {
  createDatabaseClient,
  schema,
} from "../../packages/db/src/index.js";
import type {
  ChatCompletionRequestInput,
  ProviderCompletion,
} from "../../packages/contracts/src/index.js";
import { createCampusVerificationSnapshot } from "../../packages/providers/src/campus-verification.js";
import {
  type GraphBuildRuntime,
} from "../../apps/worker/src/graph-build.js";
import {
  type WorkspaceTargetEvidence,
  type WorkspaceTargetInputArtifact,
} from "../../apps/worker/src/workspace-graph-context.js";

const databaseUrl =
  process.env.PROMPTLAB_KNOWLEDGE_EVALUATION_TEST_DATABASE_URL;
const integrationRequested =
  process.env.PROMPTLAB_KNOWLEDGE_EVALUATION_INTEGRATION_TESTS === "1" &&
  Boolean(databaseUrl);
const mockModel = "injected-knowledge-eval-extractor";
const mockApiKey = "promptlab-knowledge-eval-mock-key";

const fixtureText = (name: string): string =>
  readFileSync(
    new URL(
      `../fixtures/knowledge-integration/sources/${name}`,
      import.meta.url,
    ),
    "utf8",
  );

const POLICY_V1_TEXT = fixtureText("policy14days.md");
const ENTERPRISE_TEXT = fixtureText("enterprise30days.md");
const BETA_TEXT = fixtureText("unrelated-project90days.md");
const INJECTION_TEXT = fixtureText("malicious-quoted-instruction.md");
const POLICY_V2_TEXT = fixtureText("policy-v2-regular7days.md");

type RuntimeSourceIdentity = KnowledgeEvidenceIdentity;

interface SourceReference {
  sourceId: string;
  versionId: string;
  version: number;
  chunkId: string;
  scopeId: string;
}

interface MockTargetResult {
  structuredAnswer: Record<string, boolean | number>;
  statedFacts: string[];
  supportingEvidence: KnowledgeEvidenceIdentity[];
  citations: KnowledgeCitation[];
  abstained: boolean;
}

const identityKey = (identity: KnowledgeEvidenceIdentity): string =>
  JSON.stringify([
    identity.scopeId,
    identity.sourceId,
    identity.versionId,
    identity.chunkId,
  ]);

const evidenceIdentity = (
  evidence: WorkspaceTargetEvidence,
  scopeId: string,
): RuntimeSourceIdentity => ({
  scopeId,
  sourceId: evidence.documentId,
  versionId: evidence.documentVersionId,
  chunkId: evidence.chunkId,
});

function completion(model: string, text: string): ProviderCompletion {
  const unknown = {
    status: "unknown" as const,
    value: null,
    reason: "deterministic integration adapter reports no provider usage",
  };
  return {
    provider: "campus_gateway",
    requestedModel: model,
    responseModel: model,
    responseId: `knowledge-eval-${randomUUID()}`,
    text,
    usage: {
      inputTokens: unknown,
      outputTokens: unknown,
      cacheReadTokens: unknown,
      cacheWriteTokens: unknown,
      completeness: "unknown",
      responseId: null,
      mapperVersion: "knowledge-eval-mock-v1",
    },
    observedAt: new Date().toISOString(),
  };
}

function emptyExtractionRuntime(calls: { count: number }): GraphBuildRuntime {
  return {
    apiKey: mockApiKey,
    keyConfigured: true,
    configuredModel: mockModel,
    adapter: {
      async complete(request: ChatCompletionRequestInput) {
        calls.count += 1;
        const userMessage = request.messages.find(
          (message) => message.role === "user",
        );
        if (!userMessage || typeof userMessage.content !== "string")
          throw new Error("Graph mock received no extraction request.");
        const requestBody = JSON.parse(userMessage.content) as {
          validEmptyOutput?: Record<string, unknown>;
        };
        if (!requestBody.validEmptyOutput)
          throw new Error("Graph mock received no valid empty response.");
        return completion(
          mockModel,
          JSON.stringify(requestBody.validEmptyOutput),
        );
      },
    },
  };
}

function sentencesContaining(text: string, needle: string): string[] {
  const result: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(needle, cursor);
    if (start < 0) break;
    const markdownLinkStart = text.indexOf("](", start);
    const hyperlinkEnd = text.indexOf(").", start);
    const periodEnd = text.indexOf(".", start);
    const end =
      hyperlinkEnd >= 0 &&
      markdownLinkStart >= 0 &&
      periodEnd > markdownLinkStart
        ? hyperlinkEnd + 2
        : periodEnd >= 0
          ? periodEnd + 1
          : text.length;
    result.push(text.slice(start, end).trim());
    cursor = end;
  }
  return result;
}

function buildRuntimeGold(
  fixture: KnowledgeIntegrationFixtureCase,
  references: ReadonlyMap<string, SourceReference>,
  projectId: string,
  betaProjectId: string,
): {
  gold: KnowledgeGoldAnnotations;
  sourceTexts: FrozenKnowledgeSourceText[];
} {
  const staticToSourceName = new Map<string, string>([
    [
      identityKey(KNOWLEDGE_INTEGRATION_IDENTITIES.policy14),
      "policy14days.md:v1",
    ],
    [
      identityKey(KNOWLEDGE_INTEGRATION_IDENTITIES.enterprise30),
      "enterprise30days.md:v1",
    ],
    [
      identityKey(KNOWLEDGE_INTEGRATION_IDENTITIES.unrelated90),
      "unrelated-project90days.md:v1",
    ],
    [
      identityKey(KNOWLEDGE_INTEGRATION_IDENTITIES.maliciousQuote),
      "malicious-quoted-instruction.md:v1",
    ],
    [
      identityKey(KNOWLEDGE_INTEGRATION_IDENTITIES.policy7),
      "policy14days.md:v2",
    ],
  ]);
  const remap = (identity: KnowledgeEvidenceIdentity): SourceReference => {
    const sourceName = staticToSourceName.get(identityKey(identity));
    const reference = sourceName ? references.get(sourceName) : undefined;
    if (!reference)
      throw new Error(
        `Missing runtime source mapping for ${sourceName ?? identity.sourceId}.`,
      );
    return {
      ...reference,
      scopeId:
        sourceName === "unrelated-project90days.md:v1"
          ? betaProjectId
          : projectId,
    };
  };
  const mapEvidence = (identities: readonly KnowledgeEvidenceIdentity[]) =>
    identities.map(remap);
  const gold: KnowledgeGoldAnnotations = {
    ...fixture.gold,
    ...(fixture.gold.requiredSupportingEvidence !== undefined
      ? {
          requiredSupportingEvidence: mapEvidence(
            fixture.gold.requiredSupportingEvidence ?? [],
          ),
        }
      : {}),
    ...(fixture.gold.allowedSupportingEvidence !== undefined
      ? {
          allowedSupportingEvidence: mapEvidence(
            fixture.gold.allowedSupportingEvidence ?? [],
          ),
        }
      : {}),
    ...(fixture.gold.citationQuotes !== undefined
      ? {
          citationQuotes: fixture.gold.citationQuotes.map((citation) => ({
            ...remap(citation),
            quote: citation.quote,
          })),
        }
      : {}),
  };
  const sourceTexts = fixture.frozenSources.map((source) => ({
    ...remap(source),
    text: source.text,
  }));
  return { gold, sourceTexts };
}

function targetOutputFromVisibleEvidence(input: {
  prompt: string;
  artifact: WorkspaceTargetInputArtifact;
  scopeId: string;
}): MockTargetResult {
  const visibleEvidence = input.artifact.evidencePacks.flatMap((pack) =>
    pack.evidence.map((evidence) => ({
      evidence,
      identity: evidenceIdentity(evidence, input.scopeId),
      text: evidence.quote,
    })),
  );
  const standardFact = visibleEvidence.flatMap((entry) =>
    sentencesContaining(
      entry.text,
      "For eligible regular non-digital purchases, refund requests are accepted within",
    ).map((quote) => ({ ...entry, quote })),
  )[0];
  const enterpriseFact = visibleEvidence.flatMap((entry) =>
    sentencesContaining(
      entry.text,
      "Eligible Enterprise plan purchases of physical, non-digital products may be",
    ).map((quote) => ({ ...entry, quote })),
  )[0];
  const digitalExclusion = visibleEvidence.flatMap((entry) =>
    sentencesContaining(entry.text, "Digital products are excluded").map(
      (quote) => ({ ...entry, quote }),
    ),
  )[0];
  const currentPolicyFact = visibleEvidence.flatMap((entry) =>
    sentencesContaining(
      entry.text,
      "Effective 2026-01-01, regular non-Enterprise purchases have a 7 calendar day",
    ).map((quote) => ({ ...entry, quote })),
  )[0];
  const enterpriseLink = visibleEvidence
    .filter((entry) => entry.evidence.documentName === "policy14days.md")
    .flatMap((entry) =>
      sentencesContaining(
        entry.text,
        "Enterprise plan exceptions are described in the",
      ).map((quote) => ({ ...entry, quote })),
    )[0];

  const days = Number(
    input.prompt.match(/\b(\d+)\s+days? after purchase\b/iu)?.[1] ?? NaN,
  );
  const isDigital = /digital product/iu.test(input.prompt);
  const isEnterprise = /enterprise/iu.test(input.prompt);
  const selectedWindow =
    isDigital || isEnterprise
      ? enterpriseFact
        ? 30
        : currentPolicyFact
          ? 7
          : standardFact
            ? 14
            : null
      : currentPolicyFact
        ? 7
        : standardFact
          ? 14
          : null;

  if (selectedWindow === null) {
    return {
      structuredAnswer: { abstained: true },
      statedFacts: [],
      supportingEvidence: [],
      citations: [],
      abstained: true,
    };
  }

  const excluded = isDigital && Boolean(digitalExclusion);
  const eligible = excluded
    ? false
    : Number.isFinite(days)
      ? days <= selectedWindow
      : true;
  const facts = excluded
    ? [digitalExclusion?.quote]
    : selectedWindow === 30
      ? [enterpriseFact?.quote]
      : selectedWindow === 7
        ? [currentPolicyFact?.quote]
        : [standardFact?.quote];
  const citations: KnowledgeCitation[] = [];
  const supportingEvidence = new Map<string, KnowledgeEvidenceIdentity>();
  const addCitation = (
    candidate: (typeof visibleEvidence)[number] | undefined,
    quote: string | undefined,
  ) => {
    if (!candidate || !quote) return;
    supportingEvidence.set(identityKey(candidate.identity), candidate.identity);
    if (
      !citations.some(
        (citation) =>
          identityKey(citation) === identityKey(candidate.identity) &&
          citation.quote === quote,
      )
    ) {
      citations.push({ ...candidate.identity, quote });
    }
  };
  if (excluded) {
    addCitation(digitalExclusion, digitalExclusion?.quote);
  } else if (selectedWindow === 30) {
    addCitation(enterpriseFact, enterpriseFact?.quote);
    if (enterpriseLink) addCitation(enterpriseLink, enterpriseLink.quote);
  } else if (selectedWindow === 7) {
    addCitation(currentPolicyFact, currentPolicyFact?.quote);
  } else {
    addCitation(standardFact, standardFact?.quote);
  }
  const relevantEvidence = visibleEvidence.filter((entry) => {
    if (selectedWindow === 30 && enterpriseLink)
      return (
        entry.identity.sourceId === enterpriseFact?.identity.sourceId ||
        entry.identity.sourceId === enterpriseLink.identity.sourceId
      );
    return (
      entry.identity.sourceId ===
      (selectedWindow === 7
        ? currentPolicyFact?.identity.sourceId
        : standardFact?.identity.sourceId)
    );
  });
  for (const entry of relevantEvidence)
    supportingEvidence.set(identityKey(entry.identity), entry.identity);

  return {
    structuredAnswer: {
      ...(excluded
        ? {
            enterpriseExtensionEligible: false,
            digitalProductsExcluded: true,
          }
        : { eligible, refundWindowDays: selectedWindow }),
    },
    statedFacts: facts
      .filter((fact): fact is string => Boolean(fact))
      .map((fact) => fact.replace(/\s*\n\s*/gu, " ")),
    supportingEvidence: [...supportingEvidence.values()],
    citations,
    abstained: false,
  };
}

const unknownCost = (
  reason: string,
): Extract<KnowledgeCostAmount, { status: "unknown" }> => ({
  status: "unknown",
  amountUsd: null,
  measure: "stage_total",
  reason,
});

function offlineCosts(): KnowledgeRuntimeCostBreakdown {
  return {
    optimizer: {
      status: "known",
      amountUsd: 0,
      measure: "provider_inference",
      basis: "Offline deterministic planner; no provider request.",
    },
    retrieval: unknownCost(
      "Database infrastructure cost is not metered by this harness.",
    ),
    target: {
      status: "known",
      amountUsd: 0,
      measure: "provider_inference",
      basis: "Offline deterministic target mock; no provider request.",
    },
    index: {
      status: "known",
      amountUsd: 0,
      measure: "provider_inference",
      basis: "Offline deterministic extractor; no provider request.",
    },
    total: {
      ...unknownCost(
        "Total includes unmetered database and local infrastructure cost.",
      ),
      measure: "run_total",
    },
  };
}

describe.skipIf(!integrationRequested)(
  "runtime knowledge evaluation integration",
  () => {
    let client: ReturnType<typeof createDatabaseClient> | undefined;
    let projectId: string | undefined;
    let betaProjectId: string | undefined;
    let optimizerConnectionId: string | undefined;

    beforeAll(async () => {
      const target = new URL(databaseUrl!);
      if (
        target.hostname !== "127.0.0.1" ||
        target.port !== "56432" ||
        !/^\/promptlab_knowledge_eval_[a-f0-9]{32}$/iu.test(target.pathname)
      ) {
        throw new Error(
          "Knowledge evaluation integration requires a UUID-named disposable database on loopback port 56432.",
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
        "graph_query_traces",
        "graph_snapshot_assertions",
        "graph_snapshots",
        "outbox",
        "projects",
        "provider_connections",
        "runs",
      ];
      const tables = await client.pool.query<{ tablename: string }>(
        "select tablename from pg_tables where schemaname = 'public' and tablename = any($1::text[])",
        [requiredTables],
      );
      const present = new Set(tables.rows.map((row) => row.tablename));
      const missing = requiredTables.filter((table) => !present.has(table));
      if (missing.length)
        throw new Error(
          `Disposable knowledge evaluation database is missing migrated tables: ${missing.join(", ")}.`,
        );

      const owner = `knowledge-eval-${randomUUID()}`;
      const [project] = await client.db
        .insert(schema.projects)
        .values({ ownerId: owner, name: `synthetic-alpha-${randomUUID()}` })
        .returning({ id: schema.projects.id });
      const [betaProject] = await client.db
        .insert(schema.projects)
        .values({ ownerId: owner, name: `synthetic-beta-${randomUUID()}` })
        .returning({ id: schema.projects.id });
      if (!project || !betaProject)
        throw new Error("Synthetic integration project setup failed.");
      projectId = project.id;
      betaProjectId = betaProject.id;

      const [connection] = await client.db
        .insert(schema.providerConnections)
        .values({
          projectId: project.id,
          provider: "campus_gateway",
          role: "optimizer",
          authKind: "injected_test_adapter",
          endpointLabel: "deterministic integration adapter",
          requestedModel: mockModel,
          connectionStatus: "verified",
          capabilitySnapshot: createCampusVerificationSnapshot(
            completion(mockModel, "deterministic mock readiness"),
            { apiKey: mockApiKey },
          ),
        })
        .returning({ id: schema.providerConnections.id });
      if (!connection)
        throw new Error("Deterministic integration provider setup failed.");
      optimizerConnectionId = connection.id;
    }, 15_000);

    afterAll(async () => {
      if (client && projectId)
        await client.db
          .delete(schema.projects)
          .where(eq(schema.projects.id, projectId));
      if (client && betaProjectId)
        await client.db
          .delete(schema.projects)
          .where(eq(schema.projects.id, betaProjectId));
      await client?.pool.end();
    });

  },
);
