import { describe, expect, it } from "vitest";
import { ApiModelProviderError } from "@promptlab/providers";
import { CodexProviderError } from "@promptlab/providers/codex";

import {
  claudeTargetError,
  executeClaudeTargetTurn,
  isClaudeTargetSession,
  openClaudeTarget,
  type ClaudeTargetSession,
} from "./claude-target.ts";

function fakeSession(
  runTarget: ClaudeTargetSession["provider"]["runTarget"],
): ClaudeTargetSession {
  return {
    kind: "claude_cli",
    provider: { runTarget } as ClaudeTargetSession["provider"],
    close: async () => {},
  };
}

describe("Claude Code target", () => {
  it("maps provider failures onto the shared target error codes", () => {
    const timeout = claudeTargetError(
      new ApiModelProviderError("REQUEST_TIMEOUT"),
    ) as CodexProviderError;
    expect(timeout).toBeInstanceOf(CodexProviderError);
    expect(timeout.code).toBe("codex_turn_timeout");
    expect(timeout.outcomeMayBeUnknown).toBe(true);
    expect(
      (
        claudeTargetError(
          new ApiModelProviderError("HTTP_ERROR", 401),
        ) as CodexProviderError
      ).code,
    ).toBe("codex_not_logged_in");
    expect(
      (
        claudeTargetError(
          new ApiModelProviderError("MODEL_NOT_ALLOWED"),
        ) as CodexProviderError
      ).code,
    ).toBe("codex_model_unavailable");
    const other = new Error("WORKSPACE_SOURCE_MANIFEST_CHANGED");
    expect(claudeTargetError(other)).toBe(other);
  });

  it("returns text, model and usage in the target turn shape", async () => {
    let seenEffort: string | null | undefined;
    const session = fakeSession(async (input, options) => {
      seenEffort = input.reasoningEffort;
      await options?.beforeRequest?.();
      return {
        provider: "claude_cli",
        requestedModel: input.model,
        responseModel: "claude-sonnet-4-6",
        responseId: "turn-1",
        text: "Jawaban",
        observedAt: new Date().toISOString(),
        usage: {
          inputTokens: { status: "reported", value: 10, observedAt: "x", method: "m" },
          outputTokens: { status: "reported", value: 5, observedAt: "x", method: "m" },
          cacheReadTokens: { status: "unknown", value: null, reason: "r" },
          cacheWriteTokens: { status: "unknown", value: null, reason: "r" },
          completeness: "partial",
          responseId: "turn-1",
          mapperVersion: "v",
        },
      } as never;
    });
    let before = 0;
    const result = await executeClaudeTargetTurn(session, {
      requestedModel: "sonnet",
      reasoningEffort: "high",
      text: "Halo",
      beforeGeneration: async () => {
        before += 1;
      },
    });
    expect(seenEffort).toBe("high");
    expect(before).toBe(1);
    expect(result).toEqual({
      text: "Jawaban",
      turnId: "turn-1",
      responseModel: "claude-sonnet-4-6",
      usage: {
        source: "claude_cli",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
    });
    expect(isClaudeTargetSession(session)).toBe(true);
  });

  it("refuses to open without a matching verification receipt", () => {
    expect(() => openClaudeTarget({}, "sonnet")).toThrow(CodexProviderError);
  });
});
