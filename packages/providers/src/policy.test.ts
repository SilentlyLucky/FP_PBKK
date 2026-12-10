import { describe, expect, it } from "vitest";

import {
  providerConnectionMatchesPolicy,
  providerPurposePolicy,
} from "./policy.js";

describe("provider purpose policy", () => {
  it.each([
    ["campus_gateway", "optimizer", true, "optimizer", true],
    ["openai_api", "optimizer", true, "optimizer", true],
    ["anthropic_api", "optimizer", true, "optimizer", true],
    ["gemini_api", "optimizer", true, "optimizer", true],
    ["deepseek_api", "optimizer", true, "optimizer", true],
    ["openai_api", "target", false, null, false],
    ["campus_gateway", "graph_indexing", true, "optimizer", true],
    ["campus_gateway", "auxiliary", true, "auxiliary", true],
    ["campus_gateway", "graph_query_model", true, "auxiliary", true],
    ["campus_gateway", "target", false, null, false],
    ["campus_gateway", "evaluator", false, null, false],
    ["codex_app_server", "target", true, "target", true],
    ["codex_app_server", "optimizer", false, null, false],
    ["codex_app_server", "graph_query_model", false, null, false],
    ["claude_cli", "target", true, "target", true],
    ["claude_cli", "optimizer", true, "optimizer", true],
    ["claude_cli", "auxiliary", false, null, false],
    ["fixture", "optimizer", false, null, false],
  ] as const)(
    "%s / %s policy",
    (provider, purpose, supported, role, executable) => {
      expect(providerPurposePolicy(provider, purpose)).toMatchObject({
        supported,
        role,
        executable,
      });
    },
  );

  it("keeps Codex limited to the verified target role", () => {
    expect(providerPurposePolicy("codex_app_server", "target")).toMatchObject({
      supported: true,
      role: "target",
      executable: true,
      reason: null,
    });
    expect(providerPurposePolicy("campus_gateway", "target")).toMatchObject({
      supported: false,
      role: null,
      executable: false,
    });
    expect(providerPurposePolicy("fixture", "target").reason).toBe(
      "fixture_provider_disabled",
    );
  });

  it("requires the current API credential fingerprint for optimizer runs", () => {
    const policy = providerPurposePolicy("openai_api", "optimizer");
    const connection = {
      provider: "openai_api",
      role: "optimizer",
      connectionStatus: "verified",
      requestedModel: "gpt-4.1-mini",
      credentialFingerprint: "sha256:verified-key",
    };

    expect(
      providerConnectionMatchesPolicy(
        "openai_api",
        "gpt-4.1-mini",
        policy,
        connection,
        "sha256:verified-key",
      ),
    ).toBe(true);
    expect(
      providerConnectionMatchesPolicy(
        "openai_api",
        "gpt-4.1-mini",
        policy,
        connection,
        "sha256:rotated-key",
      ),
    ).toBe(false);
  });

  it("requires provider, role, verified status, and model to match", () => {
    const policy = providerPurposePolicy("campus_gateway", "optimizer");
    const connection = {
      provider: "campus_gateway",
      role: "optimizer",
      connectionStatus: "verified",
      requestedModel: "qwen-test",
      credentialFingerprint: "sha256:test-credential",
    };

    expect(
      providerConnectionMatchesPolicy(
        "campus_gateway",
        "qwen-test",
        policy,
        connection,
      ),
    ).toBe(true);
    expect(
      providerConnectionMatchesPolicy(
        "campus_gateway",
        "qwen-test",
        policy,
        connection,
        "sha256:test-credential",
      ),
    ).toBe(true);
    expect(
      providerConnectionMatchesPolicy(
        "campus_gateway",
        "qwen-test",
        policy,
        connection,
        "sha256:rotated-credential",
      ),
    ).toBe(false);
    expect(
      providerConnectionMatchesPolicy("campus_gateway", "qwen-test", policy, {
        ...connection,
        provider: "codex_app_server",
      }),
    ).toBe(false);
    expect(
      providerConnectionMatchesPolicy("campus_gateway", "qwen-test", policy, {
        ...connection,
        role: "target",
      }),
    ).toBe(false);
    expect(
      providerConnectionMatchesPolicy("campus_gateway", "qwen-test", policy, {
        ...connection,
        connectionStatus: "configured_unverified",
      }),
    ).toBe(false);
    expect(
      providerConnectionMatchesPolicy("campus_gateway", "qwen-test", policy, {
        ...connection,
        requestedModel: "other-model",
      }),
    ).toBe(false);
    expect(
      providerConnectionMatchesPolicy(
        "codex_app_server",
        "codex-target",
        providerPurposePolicy("codex_app_server", "target"),
        {
          ...connection,
          provider: "codex_app_server",
          role: "target",
          requestedModel: "codex-target",
        },
      ),
    ).toBe(true);
  });
});
