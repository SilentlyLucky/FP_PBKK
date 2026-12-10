# Bounded Workspace retrieval tools

## Selected source scope

Workspace run selections and frozen source manifests accept at most 256 source IDs. An empty selection means no sources. The optimizer receives only a selected-source count and a run-scoped selection reference in its planning context. Planner search actions do not accept source IDs; the worker applies the complete server-side selection. Search results still have a separate evidence limit of at most 20. Per-evidence source and chunk IDs remain in bounded retrieval observations when needed for citations and reads.

The existing source manifest, permission, version, checksum, and egress checks remain authoritative. A `local_only` source cannot be sent to the Campus optimizer or the Codex target. Source reads and cache hits recheck the current manifest and selected scope. Frozen evidence must still match its document version ID, version number, and checksum.

## Search then read pages

`search_knowledge` accepts a result limit from 1 to 20 and returns bounded previews with evidence, chunk, source, version, checksum, page, and trace provenance. Search `hasMore` remains an inference from retrieval clipping metadata, not an exact total-hit count.

`get_source` remains compatible with legacy `{ chunkId }` calls. It accepts optional opaque `cursor`, bounded `maxBytes`, and a `neighbor` direction (`previous` or `next`). The default page is 4,096 UTF-8 bytes; a page cannot exceed 8,192 bytes. A run can make at most four source reads and return at most 32 KiB total. Workspace permits seven bounded decision turns and eight tool calls, leaving a final turn for the verified target result.

The worker creates high-entropy cursor keys in a per-run map. The server stores the byte offset; the model never provides an offset or path. Each cursor is bound to the run, selected manifest, chunk, source, document version ID and number, and checksum. Every read rechecks the current manifest and source scope before resolving the cursor. Unknown, modified, cross-run, cross-source, or stale cursors fail closed.

Pages use contiguous UTF-8 byte windows and never split a code point. Each read reports its source page citation and `{ startByte, endByte, totalBytes }` span. `pageCursor` repeats the current page; `nextCursor` advances to the next contiguous window and is `null` exactly when the chunk ends. When planner compaction shortens a page, the observation retains both cursors and sets `readAgainRequired`; replay that page with a `maxBytes` no larger than the visible excerpt before advancing.

An optional neighbor request is honored only on the first page. It asks for at most one adjacent chunk, keeps the result inside the same selected source version and checksum, and caps the combined primary/adjacent evidence at two items and 12 KiB of chunk text. The planner receives an adjacent evidence preview with its own version, checksum, page, heading, and citation provenance; the full adjacent chunk is retained in the target evidence pack. If there is no adjacent chunk, the result reports that reason. A neighbor request with a continuation cursor does not expand again.

## Retrieval packing and executor limits

The database still ranks its bounded candidate pools before packing final evidence: lexical search considers up to 600 candidates, hybrid retrieval up to 100 vector results, full-context retrieval up to 1,200 rows, and graph evidence scanning up to 1,200 rows. A caller-supplied evidence limit is capped at 20. Full-context retrieval may inspect one extra ordered chunk to detect clipping. Graph paths are returned only when the complete path fits the final evidence limit; paths are not partially returned. Callers that omit the evidence limit keep their existing database behavior and default pack limit.

`createToolExecutor` copies only bounded JSON values. It limits traversal to depth 16, 2,048 values, and 256 items per array or object, and rejects cycles, accessors, unsupported instances, non-finite numbers, and outputs over 64 KiB. Workspace separately limits cumulative serialized prior observations to 64 KiB. The optional cursor fields do not change other callers that continue to send `{ chunkId }`.

## Planner and history budgets

Workspace planning uses strict discriminated action objects (`search_knowledge`, `search_graph_entities`, `get_source`, `rewrite`, `no_change`, or `clarification`). Tool actions contain only their required arguments. The worker normalizes them into the existing agent decision contract, whose mandatory memory, retrieval, optimization, and target gates still apply. The Campus gateway does not get a constrained-decoding claim; the worker validates one complete JSON action and rejects extra, missing, invalid, or unavailable fields without blind retries.

Decision output is capped at 256 tokens for a trivial prompt and 768 otherwise. A `rewrite` decision contains metadata only and triggers a separate plain-text rewrite request with an 8,192 token requested cap, further bounded by the configured provider limits and input-context budget. The full original prompt remains intact in that stage. The no-change action returns only a short reason; the server retains and sends the original prompt. Empty or cut rewrites fail. A rewrite must preserve deterministic literal checks extracted from quoted/code text, URLs, numbers, and code blocks; this check is a guardrail, not a semantic quality evaluation.

The entire current user prompt is kept intact. If it cannot fit the UTF-8 input planner budget with the rewrite or decision output reserve, the worker returns an explicit context-budget error rather than summarizing it. Estimates remain conservative serialized UTF-8 upper bounds; they are not exact Qwen tokenizer counts.

Tool outputs remain capped at 64 KiB each and retained observations at 64 KiB per run. The latest search preview or source excerpt remains visible. Older tool content compacts to bounded facts and provenance. Duplicate quotes are omitted when their text already appears in a preview or source page. When compaction removes source text, it preserves provenance and the replay cursor so the model can reread without skipping unseen bytes.

The per-run retrieval cache is bounded by entry count and serialized bytes. Its key includes the query, retrieval strategy, result limit, run, selected source IDs, and each selected source's version, checksum, and permission. The worker rechecks selection scope and current manifest state before returning a cache hit.

## Implementation references

- Shared bounds and tool schema: [contracts](../../packages/contracts/src/index.ts)
- Agent turn and read gates: [agent](../../packages/agent/src/index.ts)
- Cursor state: [source pagination](../../apps/worker/src/workspace-source-pagination.ts)
- Prompt and history budgets: [workspace context](../../apps/worker/src/workspace-chat-context.ts)
- Action and rewrite parsing: [workspace decisions](../../apps/worker/src/workspace-chat-decision.ts)
- Worker manifest, retrieval, and target integration: [worker](../../apps/worker/src/main.ts)
- Optimizer-only runtime resources: [runtime guidance](../../apps/worker/runtime-guidance/AGENTS.md)
