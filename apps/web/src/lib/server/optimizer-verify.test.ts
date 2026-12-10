import { afterEach, describe, expect, it, vi } from "vitest";
import {
  campusCredentialFingerprint,
  CAMPUS_VERIFICATION_PROVENANCE,
} from "@promptlab/providers/campus-verification";
import { CAMPUS_CHAT_COMPLETIONS_ENDPOINT } from "@promptlab/providers/campus";

import { optimizerVerificationIsCurrent } from "./optimizer-verify";

const snapshot = (endpoint: string, apiKey: string, model = "qwen3:14b") => ({
  schemaVersion: 1,
  verification: {
    provider: "campus_gateway",
    status: "verified",
    provenance: CAMPUS_VERIFICATION_PROVENANCE,
    credentialFingerprint: campusCredentialFingerprint(apiKey),
    endpoint,
    requestedModel: model,
  },
});

describe("optimizerVerificationIsCurrent", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("treats a verification for an old gateway address as stale", () => {
    vi.stubEnv("PROMPTLAB_CAMPUS_API_KEY", "test-key");
    expect(
      optimizerVerificationIsCurrent(
        "campus_gateway",
        "qwen3:14b",
        snapshot(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, "test-key"),
      ),
    ).toBe(true);
    expect(
      optimizerVerificationIsCurrent(
        "campus_gateway",
        "qwen3:14b",
        snapshot("https://old-gateway.example/v1/chat/completions", "test-key"),
      ),
    ).toBe(false);
  });

  it("treats a changed key or model as stale", () => {
    vi.stubEnv("PROMPTLAB_CAMPUS_API_KEY", "new-key");
    const old = snapshot(CAMPUS_CHAT_COMPLETIONS_ENDPOINT, "old-key");
    expect(
      optimizerVerificationIsCurrent("campus_gateway", "qwen3:14b", old),
    ).toBe(false);
    vi.stubEnv("PROMPTLAB_CAMPUS_API_KEY", "old-key");
    expect(
      optimizerVerificationIsCurrent("campus_gateway", "qwen3:32b", old),
    ).toBe(false);
  });
});
