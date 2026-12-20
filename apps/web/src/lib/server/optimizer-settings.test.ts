import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema, type Database } from "@promptlab/db";
import { optimizerCredentialFingerprintFromEnvironment } from "@promptlab/providers";

import { optimizerSettingsPayload } from "./optimizer-settings.js";

const projectId = "0d5a5412-7abe-4a48-b733-4e41508c9fc0";
const connectionId = "1d5a5412-7abe-4a48-b733-4e41508c9fc0";
const secret = "vllm-server-only-test-secret";
const model = "Qwen/Qwen3.5-9B";
const otherModel = "Qwen/Qwen3-14B";

function fakeDatabase(
  fingerprint: string,
  storedProvider = "vllm_local",
): Database {
  const db = {
    select: () => {
      let table: unknown;
      const builder = {
        from(value: unknown) {
          table = value;
          return builder;
        },
        where() {
          return builder;
        },
        async limit() {
          if (table === schema.projects) {
            return [
              {
                optimizerProvider: storedProvider,
                optimizerModel: model,
              },
            ];
          }
          if (table === schema.providerConnections) {
            return [
              {
                id: connectionId,
                provider: "vllm_local",
                requestedModel: model,
                connectionStatus: "verified",
                checkedAt: new Date("2026-11-17T00:00:00.000Z"),
                capabilitySnapshot: {
                  optimizerVerification: {
                    credentialFingerprint: fingerprint,
                    requestedModel: model,
                  },
                },
              },
            ];
          }
          return [];
        },
      };
      return builder;
    },
  };
  return db as unknown as Database;
}

beforeEach(() => {
  vi.stubEnv("PROMPTLAB_VLLM_BASE_URL", "http://vllm.test/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("safe optimizer settings response", () => {
  it("does not expose API key values in the provider or connection response", async () => {
    vi.stubEnv("PROMPTLAB_VLLM_API_KEY", secret);
    vi.stubEnv("PROMPTLAB_VLLM_MODEL", model);
    vi.stubEnv("PROMPTLAB_VLLM_MODELS", model);
    const fingerprint =
      optimizerCredentialFingerprintFromEnvironment("vllm_local");
    expect(fingerprint).not.toBeNull();
    const payload = await optimizerSettingsPayload(
      fakeDatabase(fingerprint!),
      projectId,
    );

    expect(payload).toMatchObject({
      selection: { provider: "vllm_local", model: model },
      connection: {
        id: connectionId,
        provider: "vllm_local",
        requestedModel: model,
        connectionStatus: "verified",
        checkedAt: "2026-11-17T00:00:00.000Z",
      },
    });
    expect(
      payload?.providers.find((provider) => provider.provider === "vllm_local"),
    ).toMatchObject({
      defaultModel: model,
      models: [model],
      modelListConfigured: true,
    });
    expect(JSON.stringify(payload)).not.toContain(secret);
  });

  it("distinguishes a default model from an explicit one-model allow-list", async () => {
    vi.stubEnv("PROMPTLAB_VLLM_API_KEY", secret);
    vi.stubEnv("PROMPTLAB_VLLM_MODEL", model);
    vi.stubEnv("PROMPTLAB_VLLM_MODELS", "");
    const fingerprint =
      optimizerCredentialFingerprintFromEnvironment("vllm_local");

    const payload = await optimizerSettingsPayload(
      fakeDatabase(fingerprint!),
      projectId,
    );

    expect(payload?.providers).toContainEqual(
      expect.objectContaining({
        provider: "vllm_local",
        defaultModel: model,
        models: [model],
        modelListConfigured: false,
      }),
    );
  });

  it.each([
    [
      "model is no longer allowed",
      "server-key",
      otherModel,
      `sha256:${"a".repeat(64)}`,
    ],
    ["credential rotated", "rotated-key", model, `sha256:${"a".repeat(64)}`],
    [
      "credential configuration is missing",
      null,
      model,
      `sha256:${"a".repeat(64)}`,
    ],
  ])(
    "does not report a saved connection as verified when %s",
    async (_case, key, allowedModels, storedFingerprint) => {
      vi.stubEnv("PROMPTLAB_VLLM_API_KEY", key ?? "");
      vi.stubEnv("PROMPTLAB_VLLM_MODEL", model);
      vi.stubEnv("PROMPTLAB_VLLM_MODELS", allowedModels);

      const payload = await optimizerSettingsPayload(
        fakeDatabase(storedFingerprint),
        projectId,
      );

      expect(payload?.connection?.connectionStatus).toBe(
        "configured_unverified",
      );
    },
  );

  it("treats a project that still stores an old provider as Senopati", async () => {
    vi.stubEnv("PROMPTLAB_VLLM_API_KEY", secret);
    vi.stubEnv("PROMPTLAB_VLLM_MODEL", model);
    const fingerprint =
      optimizerCredentialFingerprintFromEnvironment("vllm_local");
    const payload = await optimizerSettingsPayload(
      fakeDatabase(fingerprint!, "campus_gateway"),
      projectId,
    );
    expect(payload?.selection).toEqual({ provider: "vllm_local", model });
    expect(payload?.providers.map((item) => item.provider)).toEqual([
      "vllm_local",
    ]);
  });
});
