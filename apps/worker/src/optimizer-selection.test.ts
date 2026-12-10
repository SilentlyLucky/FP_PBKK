import { describe, expect, it } from "vitest";

import {
  frozenOptimizerConnectionMatches,
  resolveFrozenOptimizerSelection,
} from "./optimizer-selection.ts";

describe("frozen optimizer selection", () => {
  it("uses the captured provider, model, connection, and fingerprint", () => {
    const selection = resolveFrozenOptimizerSelection({
      configSnapshot: {
        optimizerSelection: {
          provider: "openai_api",
          model: "gpt-4.1-mini",
          connectionId: "0d5a5412-7abe-4a48-b733-4e41508c9fc0",
          credentialFingerprint: `sha256:${"a".repeat(64)}`,
        },
      },
      runProvider: "codex_app_server",
      runRequestedModel: "gpt-6.1-codex",
      providerConnectionId: "1d5a5412-7abe-4a48-b733-4e41508c9fc0",
      workspaceChat: false,
      needsSecondaryOptimizer: true,
    });

    expect(selection).toEqual({
      provider: "openai_api",
      model: "gpt-4.1-mini",
      connectionId: "0d5a5412-7abe-4a48-b733-4e41508c9fc0",
      credentialFingerprint: `sha256:${"a".repeat(64)}`,
    });
    expect(
      frozenOptimizerConnectionMatches({
        selection: selection!,
        connection: {
          id: selection!.connectionId!,
          provider: "openai_api",
          requestedModel: "gpt-4.1-mini",
        },
        currentCredentialFingerprint: `sha256:${"a".repeat(64)}`,
      }),
    ).toBe(true);
    expect(
      frozenOptimizerConnectionMatches({
        selection: selection!,
        connection: {
          id: selection!.connectionId!,
          provider: "openai_api",
          requestedModel: "gpt-4.1-mini",
        },
        currentCredentialFingerprint: `sha256:${"b".repeat(64)}`,
      }),
    ).toBe(false);
  });

  it("keeps legacy Campus models frozen and never reads project defaults", () => {
    expect(
      resolveFrozenOptimizerSelection({
        configSnapshot: { optimizerModel: "legacy-campus-model" },
        runProvider: "codex_app_server",
        runRequestedModel: "gpt-target",
        providerConnectionId: "1d5a5412-7abe-4a48-b733-4e41508c9fc0",
        workspaceChat: false,
        needsSecondaryOptimizer: true,
      }),
    ).toEqual({
      provider: "campus_gateway",
      model: "legacy-campus-model",
      connectionId: null,
      credentialFingerprint: null,
    });
    expect(
      resolveFrozenOptimizerSelection({
        configSnapshot: {},
        runProvider: "codex_app_server",
        runRequestedModel: "gpt-target",
        providerConnectionId: null,
        workspaceChat: false,
        needsSecondaryOptimizer: true,
      }),
    ).toBeNull();
  });

  it.each([
    [
      "unknown provider",
      {
        provider: "new_or_unknown_provider",
        model: "frozen-model",
        connectionId: "0d5a5412-7abe-4a48-b733-4e41508c9fc0",
        credentialFingerprint: `sha256:${"a".repeat(64)}`,
      },
    ],
    [
      "missing frozen fields",
      {
        provider: "openai_api",
        model: "frozen-model",
      },
    ],
  ])(
    "fails closed for a present but invalid selection snapshot (%s)",
    (_name, optimizerSelection) => {
      expect(
        resolveFrozenOptimizerSelection({
          configSnapshot: {
            optimizerSelection,
            optimizerModel: "legacy-campus-model",
          },
          runProvider: "campus_gateway",
          runRequestedModel: "legacy-chat-model",
          providerConnectionId: "1d5a5412-7abe-4a48-b733-4e41508c9fc0",
          workspaceChat: true,
          needsSecondaryOptimizer: true,
        }),
      ).toBeNull();
    },
  );

  it("accepts an absent selection snapshot only through the legacy Campus path", () => {
    expect(
      resolveFrozenOptimizerSelection({
        configSnapshot: { optimizerModel: "legacy-campus-model" },
        runProvider: "future_provider",
        runRequestedModel: "gpt-target",
        providerConnectionId: null,
        workspaceChat: false,
        needsSecondaryOptimizer: true,
      }),
    ).toBeNull();
    expect(
      resolveFrozenOptimizerSelection({
        configSnapshot: { optimizerModel: "legacy-campus-model" },
        runProvider: "codex_app_server",
        runRequestedModel: "gpt-target",
        providerConnectionId: null,
        workspaceChat: false,
        needsSecondaryOptimizer: true,
      }),
    ).toEqual({
      provider: "campus_gateway",
      model: "legacy-campus-model",
      connectionId: null,
      credentialFingerprint: null,
    });
  });
});
