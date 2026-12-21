/**
 * Baseline for the Pengujian comparison: the message goes to Qwen alone, with
 * the sampling of the benchmark baselines in promptlab-pilot (phase0b.py).
 * No router, no task specification, no sandbox, no document evidence, no
 * language note and no second attempt. What Qwen returns is what is shown.
 *
 *   direct    thinking off, 8192 tokens,  0.7 / 0.8  / presence 1.5, seed 1000
 *   thinking  thinking on,  32768 tokens, 1.0 / 0.95 / presence 1.5, seed 1003
 */
import type {
  StreamChat,
  StreamChatRequest,
  StreamChatResult,
} from "./vllm-stream.ts";
import {
  fallbackPahamiSpec,
  type AnswerPolicy,
  type WorkspaceV4Result,
} from "./workspace-v4.ts";

export const BASELINE_DIRECT_CAP = 8192;
export const BASELINE_THINK_CAP = 32_768;

export function baselineRequest(
  promptText: string,
  thinking: boolean,
): StreamChatRequest {
  return {
    messages: [{ role: "user", content: promptText }],
    think: thinking,
    temperature: thinking ? 1 : 0.7,
    topP: thinking ? 0.95 : 0.8,
    topK: 20,
    presencePenalty: 1.5,
    maxTokens: thinking ? BASELINE_THINK_CAP : BASELINE_DIRECT_CAP,
    seed: thinking ? 1003 : 1000,
    timeoutMs: thinking ? 1_800_000 : 600_000,
  };
}

/** Shown when Qwen stops before writing any answer, instead of failing the run. */
export function baselineEmptyAnswerNotice(call: StreamChatResult): string {
  if (call.stop === "length")
    return `Qwen berhenti karena batas ${call.maxTokens.toLocaleString("id-ID")} token tercapai sebelum menulis jawaban.`;
  if (call.stop === "repeat")
    return "Qwen berhenti karena keluarannya berulang sebelum menulis jawaban.";
  if (call.stop === "timeout")
    return "Qwen berhenti karena melewati batas waktu sebelum menulis jawaban.";
  return "Qwen tidak mengembalikan jawaban.";
}

export interface BaselineDependencies {
  promptText: string;
  thinking: boolean;
  chat: StreamChat;
  signal: AbortSignal;
  /** Called after the model call, for usage records and the call log. */
  onCall(
    label: string,
    request: StreamChatRequest,
    result: StreamChatResult,
  ): Promise<void>;
  emit(phase: string, payload: Record<string, unknown>): Promise<void>;
}

export async function runWorkspaceBaseline(
  deps: BaselineDependencies,
): Promise<Extract<WorkspaceV4Result, { outcome: "answered" }>> {
  await deps.emit("baseline", {
    summary: deps.thinking
      ? "Qwen menjawab langsung dengan thinking, tanpa agen."
      : "Qwen menjawab langsung tanpa thinking, tanpa agen.",
    thinking: deps.thinking,
  });
  const request = baselineRequest(deps.promptText, deps.thinking);
  const call = await deps.chat(request, deps.signal);
  await deps.onCall("baseline", request, call);
  const text = call.content.trim() || baselineEmptyAnswerNotice(call);
  const policy: AnswerPolicy = {
    route: "chat",
    enableThinking: deps.thinking,
    temperature: request.temperature,
    topP: request.topP,
    topK: request.topK ?? 20,
    presencePenalty: request.presencePenalty ?? 0,
    maxOutputTokens: request.maxTokens,
    system: "",
  };
  return {
    outcome: "answered",
    spec: fallbackPahamiSpec({ current: deps.promptText, hasSources: false }),
    specSource: "baseline",
    policy,
    evidence: null,
    answer: text,
    modelCalls: 1,
    solver: null,
  };
}
