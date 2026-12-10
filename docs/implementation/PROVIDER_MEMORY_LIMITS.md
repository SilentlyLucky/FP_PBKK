# Campus provider memory limits

Campus chat now bounds combined prompt budgets, request and response bodies, and inference admission. These limits reduce memory and concurrency pressure for Qwen 3 14B retrieval augmented generation. The authorized endpoint, optimization and security gates, and tool and native probe schemas are unchanged. User and system messages are never silently truncated.

## Qwen 3 14B context budget

Requests whose requested model contains both `qwen3` and `14b` (case-insensitive) use these defaults:

| Limit                          |                 Default |
| ------------------------------ | ----------------------: |
| Context window                 |           16,384 tokens |
| Input UTF-8 upper-bound budget | 12,288 configured units |
| Per-request output ceiling     |            8,000 tokens |
| Reserved context               |            1,024 tokens |

Before admission or network access, the provider checks that the input estimate fits the input budget, the requested output fits the output ceiling, and `input estimate + requested output + reserve` fits the context window. The 8,000-token value is a ceiling, not a fixed output allocation. A small prompt can request a larger graph extraction output when the combined budget fits; Workspace may continue requesting 2,048 tokens.

The input estimate is a conservative upper bound over the serialized JSON request framing and UTF-8 message content, plus 128 fixed framing units and 16 units per message. The byte accounting includes JSON escaping. It is compared with the input budget, then added to requested output tokens and the configured reserve for the context-budget check. The input side uses the UTF-8 estimate, not an exact model-token count: no matching Qwen3 tokenizer is bundled or enabled by default, and the estimate can reject input earlier than the model tokenizer would. The token-named input setting does not make the estimate an exact token count. This does not use a character-divided-by-four estimate.

The requested model name selects the Qwen budget. The provider does not infer a model family from the gateway response alias. A Qwen deployment configured under an alias without `qwen3` or `14b` will not receive these context checks, though byte and admission bounds still apply.

Worker chat and optimizer paths set the provider deadline from `PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS`. The default is 150,000 ms (150 seconds); valid overrides range from 1,000 to 150,000 ms. The same deadline covers waiting for local and shared admission and the subsequent request and response read. A direct `CampusChatProvider` construction that omits `timeoutMs` uses its 30-second library default; the worker paths pass the environment-resolved timeout.

## Chat request, response, and process limits

| Limit                           | Default |                        Configurable maximum |
| ------------------------------- | ------: | ------------------------------------------: |
| Serialized request body         |   2 MiB |                                      16 MiB |
| Successful chat response body   |   2 MiB |                                      16 MiB |
| Chat HTTP error body            |  64 KiB | 1 MiB and no more than the response ceiling |
| Worker chat/optimizer timeout   | 150 sec |                                   1–150 sec |
| Concurrent requests per process |       1 |                                           4 |
| Queued requests per process     |       4 |                                          16 |

Declared `Content-Length` is checked before consuming the body. Streamed bytes are counted when the header is absent or understated. Chat JSON and HTTP error bodies are fully bounded before parsing or discarding. SSE responses use the same success ceiling. Body cancellation cleanup waits no more than 50 ms before releasing the inference admission slot, including when a stream's `cancel()` never settles.

The process-wide queue covers all Campus chat operations: completion, streaming completion, capability probes, and tool probes. Queue wait is included in the hard request timeout. An aborted waiter is removed from the local queue, and an aborted shared-admission waiter does not create a lease. A full local queue returns `PROVIDER_CAPACITY_EXCEEDED`; the provider does not retry or fall back.

## Shared API and worker admission

When a shared directory is configured, the provider adds a single-host atomic directory lease after local admission. The lease lasts 30 seconds longer than the maximum 150-second request deadline, has a unique owner token, and is removed only by the matching owner. Expired leases are recovered after their recorded deadline; uninitialized leases and recovery claims use bounded stale-age recovery. Filesystem errors fail closed with `PROVIDER_CAPACITY_EXCEEDED` and never switch to local-only admission.

For the current single-host Compose deployment, set `PROMPTLAB_CAMPUS_ADMISSION_DIR=/var/lib/promptlab/provider-ledger/campus-admission` in both the `api` and `worker` environments. Both services already mount the same `provider-ledger-data:/var/lib/promptlab/provider-ledger` volume. No additional volume is needed. If the explicit setting is absent, the provider derives `campus-admission` beside `PROMPTLAB_PROVIDER_LEDGER_PATH`. If neither setting is present, the provider uses only the finite process-local queue. Shared admission does not coordinate separate hosts or separate volumes.

## Embedding response limits

Campus embedding keeps its existing endpoint policy, one-request behavior, and 768 dimensions. Its response is read under a 256 KiB default success ceiling and 64 KiB error ceiling before JSON parsing. Both declared and streamed bodies are bounded; missing or understated `Content-Length` does not bypass the streamed-byte check. Aborted reads and stalled cancellation cleanup are bounded too.

The success and error ceilings can be set with `PROMPTLAB_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES` and `PROMPTLAB_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES`. The error ceiling must not exceed the success ceiling. `CampusEmbeddingProviderConfig.maxResponseBytes` and `maxErrorResponseBytes` provide validated instance overrides.

## Environment settings

Listed numeric byte, token-named, and timeout settings are optional integer values with validated ranges. The timeout accepts 1,000–150,000 ms. Lowering only the chat response limit lowers its default error-body limit to match. An explicitly larger error-body limit is rejected.

| Setting                                               |                                                 Default |
| ----------------------------------------------------- | ------------------------------------------------------: |
| `PROMPTLAB_CAMPUS_OPTIMIZER_TIMEOUT_MS`               |                                                `150000` |
| `PROMPTLAB_CAMPUS_MAX_REQUEST_BYTES`                  |                                               `2097152` |
| `PROMPTLAB_CAMPUS_MAX_RESPONSE_BYTES`                 |                                               `2097152` |
| `PROMPTLAB_CAMPUS_MAX_ERROR_RESPONSE_BYTES`           |                                                 `65536` |
| `PROMPTLAB_CAMPUS_MAX_CONCURRENT_REQUESTS`            |                                                     `1` |
| `PROMPTLAB_CAMPUS_MAX_QUEUED_REQUESTS`                |                                                     `4` |
| `PROMPTLAB_CAMPUS_QWEN_CONTEXT_WINDOW_TOKENS`         |                                                 `16384` |
| `PROMPTLAB_CAMPUS_QWEN_INPUT_TOKEN_BUDGET`            |                                                 `12288` |
| `PROMPTLAB_CAMPUS_QWEN_OUTPUT_TOKEN_BUDGET`           |                                                  `8000` |
| `PROMPTLAB_CAMPUS_QWEN_RESERVE_TOKENS`                |                                                  `1024` |
| `PROMPTLAB_CAMPUS_ADMISSION_DIR`                      | Derived from `PROMPTLAB_PROVIDER_LEDGER_PATH`, when set |
| `PROMPTLAB_CAMPUS_EMBEDDING_MAX_RESPONSE_BYTES`       |                                                `262144` |
| `PROMPTLAB_CAMPUS_EMBEDDING_MAX_ERROR_RESPONSE_BYTES` |                                                 `65536` |

`CampusProviderConfig.limits` and embedding response config values support instance overrides. The provider root exports the admission directory resolver, provider limit types and constants, prompt upper-bound estimator, embedding response limit constants, and optional request token-accounting telemetry.

## Optional local Qwen token accounting

The legacy UTF-8 upper-bound checks always run before tokenization. A local token count can add a stricter input/context rejection when it has an explicit gateway attestation; a lower count never bypasses the existing admission check. No tokenizer is loaded unless the mode or local path is configured.

`CampusRequestOptions.onTelemetry` receives a versioned, bounded event for completion, streaming completion, and capability/tool probes. It contains serialized request byte length, the existing conservative upper-bound estimate, token-count status, prompt/schema counts when available, tokenizer identity/revision/file and template SHA-256, gateway-reported input/output tokens, their prompt-count difference, and elapsed provider latency. It omits message text, source text, credentials, response text, and request IDs. A callback exception does not affect the provider call.

Tokenizer modes are:

| Mode | Behavior |
| --- | --- |
| `off` | Default when no local path is configured. Emit byte/upper-bound metadata only. |
| `reference` | Count with an already-installed local Hugging Face tokenizer and its chat template. Label the result `reference`; never use it to relax admission. |
| `required` | Require a matching Qwen3 14B requested model, tokenizer ID/revision/backend version/file digest, and gateway template digest. Missing or mismatched attestation fails closed as `PROVIDER_REQUEST_LIMIT`. An attested count may add a stricter gate. |

Settings are optional: `PROMPTLAB_CAMPUS_TOKENIZER_MODE`, `PROMPTLAB_CAMPUS_TOKENIZER_PATH` (absolute local directory), `PROMPTLAB_CAMPUS_TOKENIZER_ID`, `PROMPTLAB_CAMPUS_TOKENIZER_REVISION`, `PROMPTLAB_CAMPUS_TOKENIZER_BACKEND_VERSION`, `PROMPTLAB_CAMPUS_TOKENIZER_SHA256`, `PROMPTLAB_CAMPUS_TOKENIZER_GATEWAY_MODEL`, and `PROMPTLAB_CAMPUS_TOKENIZER_GATEWAY_TEMPLATE_SHA256`. With only a path configured, mode defaults to `reference`. Required mode needs every pin; it does not infer a gateway template from an OpenAI-compatible API name.

The adapter calls a fixed Python helper with `python3 -I`, offline Hugging Face flags, local-files-only loading, and `trust_remote_code=false`. It runs CPU tokenization only: it does not load model weights, generate text, download files, or call a tokenizer endpoint. It bounds input to 2 MiB, output to 4 KiB, tokenizer assets to 32 MiB, and a worker run to 15 seconds. A process-local LRU stores at most 128 successful counts for five minutes, keyed by a SHA-256 of the serialized request, model, tokenizer, revision, and template identities. The cache stores no raw prompt.

Messages and tool definitions use the local tokenizer's chat template; `think:false` is forwarded as `enable_thinking=false`. A request `response_format` schema is tokenized separately because the gateway may apply it as grammar instead of prompt text. Gateway-reported `prompt_tokens` remains the live reference, and a local count is marked `attested` only after the configured model and digest pins all match.
