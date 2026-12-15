import { describe, expect, it } from "vitest";

import { parseWorkspaceTrace } from "./workspace-run-trace";

describe("parseWorkspaceTrace", () => {
  it("reads well-formed steps and keeps their short summaries", () => {
    const steps = parseWorkspaceTrace({
      steps: [
        {
          step: 1,
          kind: "retrieve",
          name: "search_knowledge",
          status: "ok",
          input: { limit: 5 },
          output: { resultCount: 1 },
        },
      ],
      omittedSteps: 0,
    });
    expect(steps).toEqual([
      {
        step: 1,
        kind: "retrieve",
        name: "search_knowledge",
        status: "ok",
        input: { limit: 5 },
        output: { resultCount: 1 },
      },
    ]);
  });

  it("drops malformed steps and never throws", () => {
    expect(parseWorkspaceTrace(undefined)).toEqual([]);
    expect(parseWorkspaceTrace("trace")).toEqual([]);
    expect(parseWorkspaceTrace({ steps: "nope" })).toEqual([]);
    expect(
      parseWorkspaceTrace({ steps: [null, { step: "1", name: "x" }] }),
    ).toEqual([]);
  });
});
