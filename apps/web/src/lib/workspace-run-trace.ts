// Read-only helpers for the workspace run step trace shown in the result view.

export type WorkspaceTraceStep = {
  step: number;
  kind: string;
  name: string;
  status: string;
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
};

// Reads the compact step trace the worker attaches to run.completed. Anything
// malformed is dropped so a bad field can never break the result view.
export function parseWorkspaceTrace(value: unknown): WorkspaceTraceStep[] {
  if (typeof value !== "object" || value === null) return [];
  const steps = (value as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const record = (item: unknown): Record<string, unknown> | null =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : null;
  return steps.flatMap((raw): WorkspaceTraceStep[] => {
    const step = record(raw);
    if (
      !step ||
      typeof step.step !== "number" ||
      typeof step.kind !== "string" ||
      typeof step.name !== "string" ||
      typeof step.status !== "string"
    ) {
      return [];
    }
    return [
      {
        step: step.step,
        kind: step.kind,
        name: step.name,
        status: step.status,
        input: record(step.input),
        output: record(step.output),
      },
    ];
  });
}

export function formatTraceValues(
  values: Record<string, unknown> | null,
): string {
  if (!values) return "";
  return Object.entries(values)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");
}
