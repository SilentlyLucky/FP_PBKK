# Qwen3 14B RAG efficiency benchmark

This benchmark compares a full selected-source prompt (`baseline`), compact selected excerpts (`compact`), and a simulated metadata-first/page-read prompt (`paginated`). Those three variants use the synthetic prior-comparison renderer. The separate `production_builder` variant calls the Workspace optimizer's production system-guidance and budgeted prompt builders with synthetic source metadata and retrieval evidence. It provides production-rendered prompt plans; live runs also parse planner actions against the Workspace schema. It does not exercise database retrieval, source authorization, or target execution. The paginated variant is an evaluation fixture; it does not add or imply a Workspace cursor API.

The checksum-pinned fixture contains six Indonesian cases: a direct fact, table arithmetic, a multi-document answer, conflicting source versions, an unanswerable question, and a long-context answer. Each case carries explicit selected source IDs, versions, and SHA-256 checksums. Before building prompts or sending a live request, the runner validates all fixture checksums and confirms every excerpt and expected citation belongs to a selected source version.

## Deterministic simulation

The default mode performs no inference and requires no provider credential. It reports serialized request bytes, the existing conservative UTF-8 upper-bound estimate, selected source metadata, and variant. It marks output validation and provider quality as `not_run`; it does not fabricate model output.

```sh
rtk proxy corepack pnpm exec tsx tools/evaluations/run-efficiency-benchmark.mts --all
```

`--all` includes only the three synthetic comparison variants and builds 18 plans. To build six production-rendered prompt plans, use `--variant production_builder`. The simulation labels each request with its builder and comparison class so the synthetic comparisons are not presented as Workspace production prompts.

## Controlled live measurement

Live requests require both `--live` and `PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS=1`. A `PROMPTLAB_LOCAL_ONLY=true` or `PROMPTLAB_LOCAL_ONLY=1` setting blocks every request, including the final pre-dispatch recheck. The runner uses only the configured Qwen3 14B model and fixed Campus gateway provider. It reads only the synthetic fixture; it does not read a project, workspace, or user source.

```sh
rtk proxy env PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS=1 node --import ./tools/load-root-env.mjs --import tsx/esm tools/evaluations/run-efficiency-benchmark.mts --live --variant compact
```

The `compact` and `production_builder` runs each use six serial requests. `--all` runs eighteen serial requests across the three synthetic comparison variants. The hard ceilings are 128 output tokens per request, 2,304 output tokens total, 12,288 conservative input units per request, 61,440 conservative input units total, and 45 seconds per request. The provider's existing request-byte, concurrency, queue, context, reserve, egress callback, and usage reporting behavior remain in force. No retries or model fallback are used.

Each live result records provider-reported input/output tokens when present, elapsed provider latency, response parse/schema validity, expected fact/citation/abstention checks for synthetic comparison variants, benchmark-process RSS, and local benchmark-process cgroup memory when available. The production builder's planner actions are parsed against the Workspace action schema, but answer quality is not assessed. Results omit prompts, fixture text, completions, API keys, and response IDs. The authorized Senopati gateway does not expose its inference cgroup or GPU metrics. The SSH-visible Braincare vLLM host is unrelated and is excluded from Qwen measurements.

The runner validates a strict JSON object with `answer`, `citations`, and `abstained`. Quality checks are deterministic fixture matching, not a blind human review or broad answer-quality claim. The output records only pass/fail components and metadata, not model answer text.

## Tokenizer status

The provider's conservative UTF-8 estimate remains the admission gate. An optional configured local tokenizer can add a stricter exact gate only after its requested model, tokenizer revision/backend version/file hash, and gateway chat-template digest are explicitly pinned and match. A reference tokenizer is labeled `reference` and never relaxes admission. The current deployment has no verified Qwen3 14B tokenizer/template pair, so an exact required count remains unavailable by default. Gateway-reported `prompt_tokens` is the live input-token measure when returned.

See [provider memory limits](../implementation/PROVIDER_MEMORY_LIMITS.md) for tokenizer mode settings, telemetry fields, and local adapter bounds.
