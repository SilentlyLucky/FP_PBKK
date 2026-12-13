import { describe, expect, it } from "vitest";

import {
  isSafeOptimizerModelId,
  optimizerSelectionValue,
  optimizerProviderHasModelList,
  parseOptimizerSelectionValue,
  parseOptimizerSettings,
} from "./optimizer-model-state";

describe("optimizer model selection", () => {
  it("reads only safe provider metadata and the saved model choice", () => {
    const settings = parseOptimizerSettings({
      selection: { provider: "openai_api", model: "gpt-4.1-mini" },
      providers: [
        {
          provider: "openai_api",
          label: "OpenAI API",
          configured: true,
          models: ["gpt-4.1-mini", "../unsafe"],
          defaultModel: "gpt-4.1-mini",
          modelListConfigured: false,
          apiKey: "must not be read",
        },
      ],
      connection: {
        id: "connection-1",
        provider: "openai_api",
        requestedModel: "gpt-4.1-mini",
        connectionStatus: "verified",
        checkedAt: "2026-11-17T00:00:00.000Z",
      },
    });

    expect(settings.selection).toEqual({
      provider: "openai_api",
      model: "gpt-4.1-mini",
    });
    expect(settings.providers[0]?.models).toEqual(["gpt-4.1-mini"]);
    expect(settings.providers[0]?.modelListConfigured).toBe(false);
    expect(settings.providers[0]).not.toHaveProperty("apiKey");
    expect(settings.connection?.id).toBe("connection-1");
  });

  it("rejects an unknown provider or malformed selection response", () => {
    expect(() =>
      parseOptimizerSettings({
        selection: { provider: "codex_login", model: "gpt-4.1-mini" },
        providers: [],
      }),
    ).toThrow("Pilihan model optimasi tidak valid.");
    expect(() => parseOptimizerSettings(null)).toThrow(
      "Pengaturan model optimasi tidak dapat dibaca.",
    );
    expect(
      parseOptimizerSettings({
        selection: { provider: "campus_gateway", model: "" },
        providers: [],
      }).selection.model,
    ).toBe("");
  });

  it("limits manual model identifiers to bounded safe IDs", () => {
    expect(isSafeOptimizerModelId("claude-sonnet-4")).toBe(true);
    expect(isSafeOptimizerModelId("Qwen/Qwen3.5-9B")).toBe(true);
    expect(isSafeOptimizerModelId("../private")).toBe(false);
    expect(isSafeOptimizerModelId(" model ")).toBe(false);
    expect(isSafeOptimizerModelId("x".repeat(201))).toBe(false);
  });

  it("distinguishes the configured default from an explicit model list", () => {
    expect(
      optimizerProviderHasModelList({
        provider: "openai_api",
        label: "OpenAI API",
        configured: true,
        models: ["gpt-4.1-mini"],
        defaultModel: "gpt-4.1-mini",
      }),
    ).toBe(false);
    expect(
      optimizerProviderHasModelList({
        provider: "openai_api",
        label: "OpenAI API",
        configured: true,
        models: ["gpt-4.1-mini"],
        defaultModel: null,
      }),
    ).toBe(true);
    expect(
      optimizerProviderHasModelList({
        provider: "openai_api",
        label: "OpenAI API",
        configured: true,
        models: ["gpt-4.1-mini"],
        defaultModel: "gpt-4.1-mini",
        modelListConfigured: true,
      }),
    ).toBe(true);
  });

  it("round trips a provider and model through the quick-picker value", () => {
    const selection = {
      provider: "gemini_api",
      model: "gemini-2.5-pro",
    } as const;
    expect(
      parseOptimizerSelectionValue(optimizerSelectionValue(selection)),
    ).toEqual(selection);
    expect(parseOptimizerSelectionValue("not-json")).toBeNull();
  });
});
