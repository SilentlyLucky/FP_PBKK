import { afterEach, describe, expect, it } from "vitest";
import { schema, type Database } from "@promptlab/db";
import { optimizerCredentialFingerprintFromEnvironment } from "@promptlab/providers";

import { optimizerSettingsPayload } from "./optimizer-settings.js";

const projectId = "0d5a5412-7abe-4a48-b733-4e41508c9fc0";
const connectionId = "1d5a5412-7abe-4a48-b733-4e41508c9fc0";
const secret = "openai-server-only-test-secret";
const originalKey = process.env.PROMPTLAB_OPENAI_API_KEY;
const originalModel = process.env.PROMPTLAB_OPENAI_MODEL;
const originalModels = process.env.PROMPTLAB_OPENAI_MODELS;

function fakeDatabase(fingerprint: string): Database {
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
                optimizerProvider: "openai_api",
                optimizerModel: "gpt-4.1-mini",
              },
            ];
          }
          if (table === schema.providerConnections) {
            return [
              {
                id: connectionId,
                provider: "openai_api",
                requestedModel: "gpt-4.1-mini",
                connectionStatus: "verified",
                checkedAt: new Date("2026-11-17T00:00:00.000Z"),
                capabilitySnapshot: {
                  optimizerVerification: {
                    credentialFingerprint: fingerprint,
                    requestedModel: "gpt-4.1-mini",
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

afterEach(() => {
  if (originalKey === undefined) delete process.env.PROMPTLAB_OPENAI_API_KEY;
  else process.env.PROMPTLAB_OPENAI_API_KEY = originalKey;
  if (originalModel === undefined) delete process.env.PROMPTLAB_OPENAI_MODEL;
  else process.env.PROMPTLAB_OPENAI_MODEL = originalModel;
  if (originalModels === undefined) delete process.env.PROMPTLAB_OPENAI_MODELS;
  else process.env.PROMPTLAB_OPENAI_MODELS = originalModels;
});

describe("safe optimizer settings response", () => {
  it("does not expose API key values in the provider or connection response", async () => {
    process.env.PROMPTLAB_OPENAI_API_KEY = secret;
    process.env.PROMPTLAB_OPENAI_MODEL = "gpt-4.1-mini";
    process.env.PROMPTLAB_OPENAI_MODELS = "gpt-4.1-mini";
    const fingerprint =
      optimizerCredentialFingerprintFromEnvironment("openai_api");
    expect(fingerprint).not.toBeNull();
    const payload = await optimizerSettingsPayload(
      fakeDatabase(fingerprint!),
      projectId,
    );

    expect(payload).toMatchObject({
      selection: { provider: "openai_api", model: "gpt-4.1-mini" },
      connection: {
        id: connectionId,
        provider: "openai_api",
        requestedModel: "gpt-4.1-mini",
        connectionStatus: "verified",
        checkedAt: "2026-11-17T00:00:00.000Z",
      },
    });
    expect(
      payload?.providers.find((provider) => provider.provider === "openai_api"),
    ).toMatchObject({
      defaultModel: "gpt-4.1-mini",
      models: ["gpt-4.1-mini"],
      modelListConfigured: true,
    });
    expect(JSON.stringify(payload)).not.toContain(secret);
  });

  it("distinguishes a default model from an explicit one-model allow-list", async () => {
    process.env.PROMPTLAB_OPENAI_API_KEY = secret;
    process.env.PROMPTLAB_OPENAI_MODEL = "gpt-4.1-mini";
    delete process.env.PROMPTLAB_OPENAI_MODELS;
    const fingerprint =
      optimizerCredentialFingerprintFromEnvironment("openai_api");

    const payload = await optimizerSettingsPayload(
      fakeDatabase(fingerprint!),
      projectId,
    );

    expect(payload?.providers).toContainEqual(
      expect.objectContaining({
        provider: "openai_api",
        defaultModel: "gpt-4.1-mini",
        models: ["gpt-4.1-mini"],
        modelListConfigured: false,
      }),
    );
  });

  it.each([
    [
      "model is no longer allowed",
      "server-key",
      "gpt-4.1",
      `sha256:${"a".repeat(64)}`,
    ],
    [
      "credential rotated",
      "rotated-key",
      "gpt-4.1-mini",
      `sha256:${"a".repeat(64)}`,
    ],
    [
      "credential configuration is missing",
      null,
      "gpt-4.1-mini",
      `sha256:${"a".repeat(64)}`,
    ],
  ])(
    "does not report a saved connection as verified when %s",
    async (_case, key, allowedModels, storedFingerprint) => {
      if (key === null) delete process.env.PROMPTLAB_OPENAI_API_KEY;
      else process.env.PROMPTLAB_OPENAI_API_KEY = key;
      process.env.PROMPTLAB_OPENAI_MODEL = "gpt-4.1-mini";
      process.env.PROMPTLAB_OPENAI_MODELS = allowedModels;

      const payload = await optimizerSettingsPayload(
        fakeDatabase(storedFingerprint),
        projectId,
      );

      expect(payload?.connection?.connectionStatus).toBe(
        "configured_unverified",
      );
    },
  );
});
