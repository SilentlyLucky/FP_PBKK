import type { OptimizerProviderId } from "@promptlab/contracts";

export function workspaceOptimizerCallMetrics(
  provider: OptimizerProviderId,
  optimizerCalls: number,
): { optimizerCalls: number; senopatiCalls?: number } {
  return {
    optimizerCalls,
    ...(provider === "campus_gateway" ? { senopatiCalls: optimizerCalls } : {}),
  };
}
