import { describe, expect, it } from "vitest";

import {
  parseWorkspaceChatPlannerAction,
  plannerActionJsonSchema,
  plannerRetryInstruction,
  workspaceChatOutputIssue,
} from "./workspace-chat-decision.ts";

const options = {
  allowedTools: [] as string[],
  targetRecommendationAvailable: false,
  inlineRewrite: false,
};

function issueFor(text: string, overrides = {}): string | null {
  try {
    parseWorkspaceChatPlannerAction(text, { ...options, ...overrides });
    return null;
  } catch (error) {
    return workspaceChatOutputIssue(error);
  }
}

describe("planner output rejection reasons", () => {
  it("accepts a valid no_change decision without a reason", () => {
    expect(
      issueFor(
        '{"action":"no_change","summary":"Sudah jelas.","reason":"Singkat."}',
      ),
    ).toBeNull();
  });

  it("classifies text without JSON as invalid_json", () => {
    expect(issueFor("tidak ada json di sini")).toBe("invalid_json");
  });

  it("classifies a missing required field as schema_mismatch", () => {
    expect(issueFor('{"action":"no_change","summary":"Sudah jelas."}')).toBe(
      "schema_mismatch",
    );
  });

  it("classifies a rewrite that conflicts with inline rewrite mode", () => {
    const text =
      '{"action":"rewrite","rewrittenPrompt":"x","summary":"s","changeSummary":"c","riskSummary":"r","strategy":"st"}';
    expect(issueFor(text, { inlineRewrite: false })).toBe(
      "rewrite_inline_mismatch",
    );
  });

  it("classifies a tool the server did not offer as tool_not_allowed", () => {
    expect(
      issueFor('{"action":"search_knowledge","query":"kode rahasia"}', {
        allowedTools: [],
      }),
    ).toBe("tool_not_allowed");
  });

  it("returns a null reason for errors that are not output errors", () => {
    expect(workspaceChatOutputIssue(new Error("OTHER"))).toBeNull();
  });
});

describe("plannerRetryInstruction", () => {
  it("names the inline rewrite rule that was broken", () => {
    expect(plannerRetryInstruction("rewrite_inline_mismatch", true)).toContain(
      "sertakan field rewrittenPrompt",
    );
    expect(plannerRetryInstruction("rewrite_inline_mismatch", false)).toContain(
      "jangan sertakan field rewrittenPrompt",
    );
  });

  it("falls back to the generic instruction when no reason is known", () => {
    expect(plannerRetryInstruction(null, false)).toContain("satu objek JSON");
  });
});

describe("plannerActionJsonSchema", () => {
  const schemaFor = (options: {
    allowedTools: string[];
    targetRecommendationAvailable: boolean;
    inlineRewrite: boolean;
  }) => JSON.stringify(plannerActionJsonSchema(options));

  it("offers only the actions allowed on this turn", () => {
    const schema = schemaFor({
      allowedTools: [],
      targetRecommendationAvailable: false,
      inlineRewrite: false,
    });
    expect(schema).toContain('"no_change"');
    expect(schema).toContain('"rewrite"');
    expect(schema).not.toContain('"search_knowledge"');
    expect(schema).not.toContain('"get_source"');
  });

  it("adds a retrieval action only when the tool is allowed", () => {
    const schema = schemaFor({
      allowedTools: ["search_knowledge"],
      targetRecommendationAvailable: false,
      inlineRewrite: false,
    });
    expect(schema).toContain('"search_knowledge"');
    expect(schema).not.toContain('"get_source"');
  });

  it("drops targetRecommendation and rewrittenPrompt when they are not used", () => {
    const schema = schemaFor({
      allowedTools: [],
      targetRecommendationAvailable: false,
      inlineRewrite: false,
    });
    expect(schema).not.toContain("targetRecommendation");
    expect(schema).not.toContain("rewrittenPrompt");
  });

  it("keeps targetRecommendation when the target allows effort choice", () => {
    const schema = schemaFor({
      allowedTools: [],
      targetRecommendationAvailable: true,
      inlineRewrite: false,
    });
    expect(schema).toContain("targetRecommendation");
  });
});

describe("plannerActionJsonSchema chunk IDs", () => {
  it("restricts get_source to chunk IDs the server has returned", () => {
    const chunkId = "538a2a6a-59ed-472c-a4ec-45bb92e8d687";
    const schema = JSON.stringify(
      plannerActionJsonSchema({
        allowedTools: ["get_source"],
        targetRecommendationAvailable: false,
        inlineRewrite: false,
        allowedChunkIds: [chunkId],
      }),
    );
    expect(schema).toContain(chunkId);
    expect(schema).toContain('"enum"');
  });
});
