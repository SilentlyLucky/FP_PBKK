import { describe, expect, it } from "vitest";

import {
  optimizerCredentialFingerprintFromEnvironment,
  optimizerModelIsConfigured,
  optimizerProviderStatusesFromEnvironment,
} from "./optimizer-provider.js";

describe("optimizer provider environment", () => {
  it("configures local vLLM with endpoint-bound verification and model allow-list", () => {
    const env = {
      PROMPTLAB_VLLM_BASE_URL: "http://127.0.0.1:8000/v1",
      PROMPTLAB_VLLM_MODEL: "Qwen/Qwen3.5-9B",
      PROMPTLAB_VLLM_MODELS: "Qwen/Qwen3.5-9B",
    } as NodeJS.ProcessEnv;

    expect(optimizerModelIsConfigured("vllm_local", "Qwen/Qwen3.5-9B", env)).toBe(true);
    expect(optimizerModelIsConfigured("vllm_local", "other-model", env)).toBe(false);
    expect(optimizerCredentialFingerprintFromEnvironment("vllm_local", env)).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const statuses = optimizerProviderStatusesFromEnvironment(env);
    expect(statuses.filter((item) => item.provider === "vllm_local")).toHaveLength(1);
    expect(statuses.find((item) => item.provider === "vllm_local")).toMatchObject({
      keyConfigured: true,
      defaultModel: "Qwen/Qwen3.5-9B",
    });
  });

  it("exposes safe provider metadata and supports a configured model list", () => {
    const env = {
      PROMPTLAB_OPENAI_API_KEY: "server-only-test-secret",
      PROMPTLAB_OPENAI_MODELS: "gpt-4.1-mini, gpt-4.1",
    } as NodeJS.ProcessEnv;

    const providers = optimizerProviderStatusesFromEnvironment(env);
    const openai = providers.find(
      (provider) => provider.provider === "openai_api",
    );

    expect(openai).toEqual({
      provider: "openai_api",
      keyConfigured: true,
      defaultModel: null,
      models: ["gpt-4.1-mini", "gpt-4.1"],
      configurationError: null,
    });
    expect(JSON.stringify(providers)).not.toContain("server-only-test-secret");
    expect(optimizerModelIsConfigured("openai_api", "gpt-4.1-mini", env)).toBe(
      true,
    );
    expect(optimizerModelIsConfigured("openai_api", "gpt-4.1-nano", env)).toBe(
      false,
    );
  });

  it("allows a bounded manual model ID when no model list is configured", () => {
    const env = {
      PROMPTLAB_DEEPSEEK_API_KEY: "another-server-only-secret",
      PROMPTLAB_DEEPSEEK_MODEL: "deepseek-chat",
    } as NodeJS.ProcessEnv;

    expect(
      optimizerProviderStatusesFromEnvironment(env).find(
        (provider) => provider.provider === "deepseek_api",
      )?.models,
    ).toEqual(["deepseek-chat"]);
    expect(
      optimizerModelIsConfigured("deepseek_api", "deepseek-reasoner", env),
    ).toBe(true);
    expect(
      optimizerModelIsConfigured("deepseek_api", "deepseek-chat", env),
    ).toBe(true);
    expect(optimizerModelIsConfigured("deepseek_api", "../secret", env)).toBe(
      false,
    );
    expect(
      optimizerCredentialFingerprintFromEnvironment("deepseek_api", env),
    ).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("applies an explicit model list as the allow-list even when a default exists", () => {
    const env = {
      PROMPTLAB_CAMPUS_API_KEY: "campus-server-only-test-secret",
      PROMPTLAB_CAMPUS_MODEL: "qwen3:14b",
      PROMPTLAB_CAMPUS_MODELS: "qwen3:14b,qwen3:8b",
    } as NodeJS.ProcessEnv;

    expect(optimizerModelIsConfigured("campus_gateway", "qwen3:8b", env)).toBe(
      true,
    );
    expect(optimizerModelIsConfigured("campus_gateway", "qwen3:32b", env)).toBe(
      false,
    );
  });

  it("marks missing keys and invalid model configuration unavailable", () => {
    const env = {
      PROMPTLAB_GEMINI_API_KEY: "",
      PROMPTLAB_GEMINI_MODEL: "bad model",
    } as NodeJS.ProcessEnv;
    const gemini = optimizerProviderStatusesFromEnvironment(env).find(
      (provider) => provider.provider === "gemini_api",
    );

    expect(gemini).toMatchObject({
      keyConfigured: false,
      defaultModel: null,
      configurationError: "INVALID_DEFAULT_MODEL",
    });
    expect(
      optimizerModelIsConfigured("gemini_api", "gemini-2.5-flash", env),
    ).toBe(false);
  });
});
