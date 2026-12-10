# Workspace chat runtime design

## Optimizer protocol

The configured Qwen3 14B model remains the primary optimizer. Each planner call receives the complete current user prompt, bounded prior observations, selected-source count and run-scoped reference, a small action schema, and fixed optimizer guidance. The planner chooses one action: search, read a returned source chunk, rewrite, no change, or clarify. Strict parsing converts the compact action into the existing `AgentDecision` consumed by `runWorkspaceChatAgent`.

The server continues to require verified-memory search, selected GraphRAG where configured, an explicit rewrite/no-change decision, and exactly one verified Codex target call before returning a target answer. The planner cannot call the target itself. Manual model/effort selections remain fixed; auto effort recommendations are accepted only against the live target capability list already checked by the worker.

A rewrite action contains bounded summaries only. The worker then sends a separate request with the full original prompt, relevant bounded observations, and rewrite metadata. That request has its own input budget, response cap, usage record, and egress permission check. A provider response cut at its output limit is rejected by the Campus adapter. The worker also rejects empty output, oversized output, and rewrites that drop deterministic literal invariants. An exact same-text rewrite becomes an explicit no-change decision. No-change output contains no copy of the original prompt; the server retains it as the target input.

The current token planner estimates a conservative upper bound from serialized UTF-8 bytes, then records provider usage snapshots for each decision and rewrite call. It does not claim exact Qwen tokenization or constrained JSON decoding. A prompt that cannot fit without truncating user requirements fails with `WORKSPACE_CHAT_PROMPT_CONTEXT_BUDGET_EXCEEDED`.

## Retrieval and history

The worker applies selected source IDs server-side and sends a bounded count/reference to Qwen. Workspace source selections and manifests are capped at 256 IDs; search evidence has a separate cap of 20 items. Search previews retain citation provenance; `get_source` reads only a returned, admitted chunk. Opaque run-local cursors store byte offsets on the server and bind reads to the selected manifest and frozen source version/checksum. Each page validates permission, selection scope, manifest freshness, and provenance again. A first-page `get_source` request may include one previous or next chunk; the worker caps combined adjacent evidence at two items and 12 KiB of chunk text, preserves its provenance in the preview, and adds the full adjacent chunk to the target evidence pack.

The default source page is 4 KiB and the hard page ceiling is 8 KiB. A run allows four reads and 32 KiB of returned source bytes. The seven-turn and eight-tool-call budgets bound repeated paging while preserving time for optimization, the verified target call, and its final response. `pageCursor` can replay a compacted page; `nextCursor` advances a contiguous UTF-8 window and is null only at the actual chunk end. Compacted observations mark `readAgainRequired` and retain page provenance and cursor state.

The cache is per run, bounded by four entries and 64 KiB, and keyed by query, strategy, limit, selected source IDs, manifest version, checksum, and permission. The worker rechecks full scope and manifest state before serving a hit. Prior search and source observations compact as newer evidence arrives. The latest excerpt remains available; older text is reduced to provenance and replay handles. Preview/quote duplication is omitted.

## Runtime guidance resources

The worker loads the fixed [Qwen3 optimizer role](../../apps/worker/runtime-guidance/AGENTS.md) and short [skill catalog](../../apps/worker/runtime-guidance/SKILL.md). It conditionally loads the RAG skill when a source selection exists and the comparison skill when the task matches the fixed comparison detector. The loader accepts booleans, uses module-relative resource paths, and never reads a user-provided path. Docker copies the repository before launching `apps/worker/src/main.ts`, so these resources are available in both container and host execution.

These resources are used only in the Qwen optimizer's system message. The Codex target receives its existing evidence-bound target input and does not load this `AGENTS.md` or skill catalog.

## Scope and limits

`local_only` remains a no-remote-egress permission. Selected source manifest freshness, frozen document versions and checksums, target verification, campaign reservations, and before-request egress revalidation remain in force. These changes do not enable provider-native constrained decoding or claim exact Qwen tokenizer counts. The deterministic rewrite check protects extracted literals; semantic preservation still depends on the optimizer and is not a substitute for evaluation.
