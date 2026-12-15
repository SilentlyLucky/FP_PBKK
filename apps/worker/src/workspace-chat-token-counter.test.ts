import { describe, expect, it, vi } from "vitest";

import { vllmWorkspaceChatTokenCounter } from "./workspace-chat-context.ts";

const messages = [
  { role: "system", content: "Ringkas." },
  { role: "user", content: "Halo" },
];
const framing = { model: "Qwen/Qwen3.5-9B", max_tokens: 1536 };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("vllmWorkspaceChatTokenCounter", () => {
  it("returns the tokenizer count plus a margin, posting to the server root", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ count: 100 }));
    const counter = vllmWorkspaceChatTokenCounter(
      {
        PROMPTLAB_VLLM_BASE_URL: "http://vllm.internal:8000/v1",
        PROMPTLAB_VLLM_API_KEY: "test-key",
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(counter).not.toBeNull();
    await expect(counter!(messages, framing)).resolves.toBe(164);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://vllm.internal:8000/tokenize");
    expect(init.headers).toMatchObject({ authorization: "Bearer test-key" });
    expect(JSON.parse(String(init.body))).toEqual({
      model: "Qwen/Qwen3.5-9B",
      messages,
    });
  });

  it("omits the authorization header when no key is configured", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ count: 1 }));
    const counter = vllmWorkspaceChatTokenCounter(
      { PROMPTLAB_VLLM_BASE_URL: "http://127.0.0.1:8000" },
      fetchImpl as unknown as typeof fetch,
    );
    await counter!(messages, framing);
    const init = (
      fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    )[1];
    expect(init.headers).not.toHaveProperty("authorization");
  });

  it("fails closed when the tokenizer errors", async () => {
    const counter = vllmWorkspaceChatTokenCounter(
      { PROMPTLAB_VLLM_BASE_URL: "http://127.0.0.1:8000" },
      (async () =>
        jsonResponse({ error: "x" }, 500)) as unknown as typeof fetch,
    );
    await expect(counter!(messages, framing)).rejects.toThrow(
      "WORKSPACE_CHAT_TOKENIZER_UNAVAILABLE",
    );
  });

  it("fails closed on a malformed count", async () => {
    const counter = vllmWorkspaceChatTokenCounter(
      { PROMPTLAB_VLLM_BASE_URL: "http://127.0.0.1:8000" },
      (async () => jsonResponse({ count: "many" })) as unknown as typeof fetch,
    );
    await expect(counter!(messages, framing)).rejects.toThrow(
      "WORKSPACE_CHAT_TOKENIZER_UNAVAILABLE",
    );
  });

  it("returns null when no vLLM base URL is configured", () => {
    expect(vllmWorkspaceChatTokenCounter({})).toBeNull();
  });
});
