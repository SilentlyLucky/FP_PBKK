// Model decision for the folder agent, served by the same local vLLM endpoint
// the optimizer uses. The model returns one JSON action per call.
import type { FolderAgentDecide } from "./folder-agent.ts";

const SYSTEM_PROMPT = [
  "You are an agent that edits files inside one project folder.",
  "Reply with exactly one JSON object and nothing else. Allowed actions:",
  '{"action":"list","path":"<relative folder, empty for root>"}',
  '{"action":"read","path":"<relative file path>"}',
  '{"action":"search","query":"<literal text>"}',
  '{"action":"propose_patch","path":"<relative file path>","content":"<full new file content>"}',
  '{"action":"finish","summary":"<what you changed or found>"}',
  "Read a file before changing it, and send the full new content in propose_patch.",
  "Paths are relative to the folder. Never use absolute paths or ..",
  "Finish as soon as the task is done.",
].join("\n");

export function createVllmFolderAgentDecider(
  env: Record<string, string | undefined> = process.env,
): FolderAgentDecide {
  return async (transcript) => {
    const baseUrl = env.PROMPTLAB_VLLM_BASE_URL?.trim();
    if (!baseUrl) throw new Error("folder agent model is not configured");
    const response = await fetch(
      `${baseUrl.replace(/\/+$/u, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.PROMPTLAB_VLLM_API_KEY?.trim() || "no-auth"}`,
        },
        body: JSON.stringify({
          model: env.PROMPTLAB_FOLDER_AGENT_MODEL?.trim() || "Qwen/Qwen3.5-9B",
          temperature: 0,
          max_tokens: 4096,
          response_format: { type: "json_object" },
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: transcript.join("\n\n") },
          ],
        }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    if (!response.ok) throw new Error("folder agent model request failed");
    const body = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = body.choices?.[0]?.message?.content ?? "";
    return JSON.parse(content) as unknown;
  };
}
