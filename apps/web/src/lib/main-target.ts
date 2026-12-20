// PromptLab hanya memakai Senopati (Qwen di vLLM server) sebagai model utama.
// Pilihan Codex dan Claude Code sudah dihapus dari aplikasi.
export type MainTargetProvider = "vllm_local";

export const MAIN_TARGET: MainTargetProvider = "vllm_local";
export const MAIN_TARGET_NAME = "Senopati";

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
  vllmModels?: M[];
}

/** Model yang disediakan server vLLM untuk Senopati. */
export function mainTargetModels<M extends MainTargetModel>(
  payload: MainTargetPayload<M> | null | undefined,
): M[] {
  return payload?.vllmModels ?? [];
}

export function findMainTarget<T extends { provider: string; role: string }>(
  providers: readonly T[] | null | undefined,
): T | undefined {
  return providers?.find(
    (item) => item.provider === MAIN_TARGET && item.role === "target",
  );
}

export function targetVerificationRequest(
  model: string,
  projectId: string | null,
) {
  return { action: "vllm-target-verify", model, projectId } as const;
}

/** Label untuk riwayat lama yang mungkin masih dijawab Codex atau Claude Code. */
export function historicTargetLabel(provider: string | null | undefined) {
  if (provider === "codex_app_server") return "Codex (riwayat lama)";
  if (provider === "claude_cli") return "Claude Code (riwayat lama)";
  return MAIN_TARGET_NAME;
}
