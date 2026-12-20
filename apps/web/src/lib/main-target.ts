export type MainTargetProvider =
  import("@promptlab/contracts").TargetProviderId;

export interface MainTargetModel {
  id: string;
  displayName: string;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: string[];
  inputModalities?: string[];
}

export interface MainTargetPayload<
  M extends MainTargetModel = MainTargetModel,
> {
  mainTargetProvider?: string;
  codexModels?: M[];
  claudeModels?: M[];
  vllmModels?: M[];
}

export function mainTargetProviderOf(
  payload:
    | {
        mainTargetProvider?: string | null;
      }
    | null
    | undefined,
): MainTargetProvider {
  if (payload?.mainTargetProvider === "vllm_local") return "vllm_local";
  return payload?.mainTargetProvider === "claude_cli"
    ? "claude_cli"
    : "codex_app_server";
}

export function mainTargetLabel(provider: string | null | undefined): string {
  if (provider === "vllm_local") return "Senopati";
  return provider === "claude_cli" ? "Claude Code" : "Codex";
}

/** The model catalog of the project's chosen main model. */
export function mainTargetModels<M extends MainTargetModel>(
  payload: MainTargetPayload<M> | null | undefined,
): M[] {
  if (mainTargetProviderOf(payload) === "vllm_local")
    return payload?.vllmModels ?? [];
  return mainTargetProviderOf(payload) === "claude_cli"
    ? (payload?.claudeModels ?? [])
    : (payload?.codexModels ?? []);
}

export function findMainTarget<T extends { provider: string; role: string }>(
  providers: readonly T[] | null | undefined,
  provider: MainTargetProvider,
): T | undefined {
  return providers?.find(
    (item) => item.provider === provider && item.role === "target",
  );
}

export function targetVerificationRequest(
  provider: MainTargetProvider,
  model: string,
  projectId: string | null,
) {
  if (provider === "vllm_local")
    return { action: "vllm-target-verify", model, projectId };
  return {
    action: provider === "claude_cli" ? "claude-target-verify" : "codex-verify",
    model,
  };
}

export async function saveMainTarget(
  projectId: string,
  provider: MainTargetProvider,
) {
  const response = await fetch(
    "/api/projects/" + encodeURIComponent(projectId) + "/target",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider }),
    },
  );
  if (!response.ok) throw new Error("Pilihan model utama gagal disimpan.");
}
