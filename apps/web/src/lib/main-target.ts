/** The project's main (target) model: Codex or Claude Code. */
export type MainTargetProvider = "codex_app_server" | "claude_cli";

export interface MainTargetModel {
  id: string;
  displayName: string;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: string[];
  inputModalities?: string[];
}

export interface MainTargetPayload<M extends MainTargetModel = MainTargetModel> {
  mainTargetProvider?: string;
  codexModels?: M[];
  claudeModels?: M[];
}

export function mainTargetProviderOf(payload: {
  mainTargetProvider?: string | null;
} | null | undefined): MainTargetProvider {
  return payload?.mainTargetProvider === "claude_cli"
    ? "claude_cli"
    : "codex_app_server";
}

export function mainTargetLabel(provider: string | null | undefined): string {
  return provider === "claude_cli" ? "Claude Code" : "Codex";
}

/** The model catalog of the project's chosen main model. */
export function mainTargetModels<M extends MainTargetModel>(
  payload: MainTargetPayload<M> | null | undefined,
): M[] {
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
