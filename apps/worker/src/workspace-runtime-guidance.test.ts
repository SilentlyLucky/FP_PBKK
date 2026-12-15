import { describe, expect, it } from "vitest";

import {
  buildWorkspaceOptimizerSystemMessage,
  loadWorkspaceOptimizerGuidance,
  workspaceChatNeedsCompareSkill,
} from "./workspace-runtime-guidance.ts";

describe("Workspace optimizer runtime guidance", () => {
  it("loads the core role and only the deterministic relevant skills", () => {
    const base = loadWorkspaceOptimizerGuidance({
      hasSelectedSources: false,
      compareTask: false,
    });
    const rag = loadWorkspaceOptimizerGuidance({
      hasSelectedSources: true,
      compareTask: false,
    });
    const compare = loadWorkspaceOptimizerGuidance({
      hasSelectedSources: false,
      compareTask: true,
    });

    expect(base).toContain("You are Senopati, the prompt optimizer");
    expect(base).toContain("Workspace optimizer skill catalog");
    expect(base).not.toContain("# Selected source retrieval");
    expect(base).not.toContain("# Comparison prompts");
    expect(base).not.toContain("# Faithful rewrite");
    expect(base).not.toContain("# Optimizer tool use");
    expect(rag).toContain("# Selected source retrieval");
    expect(rag).not.toContain("# Comparison prompts");
    expect(compare).toContain("# Comparison prompts");
    expect(compare).not.toContain("# Selected source retrieval");
    expect(base).toContain("Do not answer the user's task");
    expect(
      buildWorkspaceOptimizerSystemMessage({
        hasSelectedSources: true,
        compareTask: true,
        stage: "decision",
      }),
    ).toContain("Follow the compact action schema in the request");
    expect(
      buildWorkspaceOptimizerSystemMessage({
        hasSelectedSources: false,
        compareTask: false,
        stage: "rewrite",
      }),
    ).toContain("editor stage");
    expect(
      buildWorkspaceOptimizerSystemMessage({
        hasSelectedSources: false,
        compareTask: false,
        stage: "review",
      }),
    ).toContain("verifier stage");
  });

  it("loads the tool skill for the planner and the rewrite skill for edit and review", () => {
    const decision = buildWorkspaceOptimizerSystemMessage({
      hasSelectedSources: false,
      compareTask: false,
      stage: "decision",
    });
    const rewrite = buildWorkspaceOptimizerSystemMessage({
      hasSelectedSources: false,
      compareTask: false,
      stage: "rewrite",
    });
    expect(decision).toContain("# Optimizer tool use");
    expect(decision).not.toContain("# Faithful rewrite");
    expect(rewrite).toContain("# Faithful rewrite");
    expect(rewrite).not.toContain("# Optimizer tool use");
  });

  it("uses provider-neutral guidance for API optimizer calls", () => {
    const guidance = buildWorkspaceOptimizerSystemMessage({
      hasSelectedSources: true,
      compareTask: true,
      provider: "openai_api",
      stage: "decision",
    });

    expect(guidance).toContain("API optimizer selected by the project");
    expect(guidance).not.toContain("Senopati");
    expect(guidance).not.toContain("Qwen");
    expect(guidance).toContain("# Selected source retrieval");
    expect(guidance).toContain("# Comparison prompts");
  });

  it.each([
    ["Compare these two drafts", true],
    ["Bandingkan dua versi", true],
    ["Perbedaan kebijakan", true],
    ["Rewrite this email", false],
  ])("detects comparison task %j", (prompt, expected) => {
    expect(workspaceChatNeedsCompareSkill(prompt)).toBe(expected);
  });
});
