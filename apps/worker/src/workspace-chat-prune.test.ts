import { describe, expect, it } from "vitest";

import { pruneWorkspacePromptSentences } from "./workspace-chat-decision.js";

describe("pruneWorkspacePromptSentences", () => {
  it("keeps an instruction question that has no question mark or protected verb", () => {
    const prompt =
      "tolong tolong dong, mohon dibantu ya. Hubungkan konsep RAG dengan dense vector index dan pretrained neural retriever. Jelaskan peran masing-masing dalam satu paragraf. Ulangi, hubungkan konsep RAG dengan dense vector index dan pretrained neural retriever.";
    const pruned = pruneWorkspacePromptSentences(prompt);
    expect(pruned).toContain(
      "Hubungkan konsep RAG dengan dense vector index dan pretrained neural retriever.",
    );
    expect(pruned).toContain(
      "Jelaskan peran masing-masing dalam satu paragraf.",
    );
    expect(pruned.match(/Hubungkan konsep RAG/gu)).toHaveLength(1);
  });

  it("keeps an Indonesian question word sentence without a question mark", () => {
    const prompt =
      "saya lupa caranya, terima kasih banyak. Apa perbedaan direct injection dan indirect injection menurut OWASP";
    const pruned = pruneWorkspacePromptSentences(prompt);
    expect(pruned).toContain(
      "Apa perbedaan direct injection dan indirect injection menurut OWASP",
    );
  });
});
