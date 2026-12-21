import { describe, expect, it, vi } from "vitest";

import {
  baselineEmptyAnswerNotice,
  baselineRequest,
  runWorkspaceBaseline,
} from "./workspace-v4-baseline.ts";
import type { StreamChatResult } from "./vllm-stream.ts";

function result(over: Partial<StreamChatResult> = {}): StreamChatResult {
  return {
    content: "Jawaban Qwen",
    thinking: "",
    toolCalls: [],
    outTokens: 12,
    promptTokens: 7,
    stop: "done",
    seconds: 1.5,
    maxTokens: 8192,
    ...over,
  };
}

async function run(thinking: boolean, call: StreamChatResult) {
  const chat = vi.fn(async () => call);
  const onCall = vi.fn(async () => undefined);
  const emit = vi.fn(async () => undefined);
  const answered = await runWorkspaceBaseline({
    promptText: "Berapa 2+2?",
    thinking,
    chat,
    signal: new AbortController().signal,
    onCall,
    emit,
  });
  return { answered, chat, onCall, emit };
}

describe("baseline Qwen saja", () => {
  it("memakai parameter direct benchmark tanpa system prompt", () => {
    expect(baselineRequest("halo", false)).toMatchObject({
      messages: [{ role: "user", content: "halo" }],
      think: false,
      temperature: 0.7,
      topP: 0.8,
      topK: 20,
      presencePenalty: 1.5,
      maxTokens: 8192,
      seed: 1000,
    });
  });

  it("memakai parameter thinking benchmark", () => {
    expect(baselineRequest("halo", true)).toMatchObject({
      think: true,
      temperature: 1,
      topP: 0.95,
      presencePenalty: 1.5,
      maxTokens: 32768,
      seed: 1003,
    });
  });

  it("satu panggilan model, tanpa Pahami dan tanpa solver", async () => {
    const { answered, chat, onCall } = await run(false, result());
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onCall).toHaveBeenCalledWith(
      "baseline",
      expect.objectContaining({ think: false }),
      expect.objectContaining({ outTokens: 12 }),
    );
    expect(answered.answer).toBe("Jawaban Qwen");
    expect(answered.modelCalls).toBe(1);
    expect(answered.solver).toBeNull();
    expect(answered.specSource).toBe("baseline");
    expect(answered.policy.enableThinking).toBe(false);
  });

  it("mode thinking menyalakan thinking", async () => {
    const { answered, chat } = await run(true, result({ maxTokens: 32768 }));
    expect(chat).toHaveBeenCalledWith(
      expect.objectContaining({ think: true, maxTokens: 32768 }),
      expect.anything(),
    );
    expect(answered.policy.enableThinking).toBe(true);
  });

  it("jawaban kosong karena terpotong diberi catatan jujur", async () => {
    const { answered } = await run(
      true,
      result({ content: "  ", stop: "length", maxTokens: 32768 }),
    );
    expect(answered.answer).toBe(
      baselineEmptyAnswerNotice(result({ stop: "length", maxTokens: 32768 })),
    );
    expect(answered.answer).toContain("32.768");
  });
});
