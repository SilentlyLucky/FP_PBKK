import { describe, expect, it } from "vitest";

import { workspaceOptimizerCallMetrics } from "./workspace-chat-metrics.ts";

describe("workspace optimizer call metrics", () => {
  it("keeps the historical Senopati count for Campus runs", () => {
    expect(workspaceOptimizerCallMetrics("campus_gateway", 2)).toEqual({
      optimizerCalls: 2,
      senopatiCalls: 2,
    });
  });

  it("records generic optimizer calls without labeling another provider as Senopati", () => {
    expect(workspaceOptimizerCallMetrics("openai_api", 2)).toEqual({
      optimizerCalls: 2,
    });
  });
});
