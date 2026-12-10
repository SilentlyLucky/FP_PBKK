# RAG efficiency rollout — 2026-11-16

## Implementation and prior verification

The rollout includes workspace source pagination and runtime guidance, planner prompt budgeting, bounded knowledge embedding and chunking changes, provider token accounting with an optional tokenizer, and conversation consent handling. The SQL alias-order bug and optional tokenizer eager `fileURL` resolution bug were fixed.

Before activation, 30 transferred runtime files were hash-verified against stable local source. No additional source backup was created or retained (transfer used in-memory tar). The candidate build succeeded. Prior checks passed: 5 opted-in PostgreSQL integration tests, 15 database unit tests, 5 UI consent tests, 50 provider tests, workspace/web/provider/database typechecks, and formatting. These checks were not rerun during this activation phase.

## Built image verification

The following critical subset was independently hashed from `/workspace` in both candidate images and matched local source in all 13 cases. This is separate from the prior 30-file transfer verification.

| Runtime path | SHA-256 |
| --- | --- |
| `apps/worker/src/main.ts` | `d5f46a3a6e98092d2871915351116a5bbc969a1eaeca00fe857b981f729e5798` |
| `apps/worker/src/workspace-source-pagination.ts` | `9880fce9b56a47a5e73f9ad0df393857c43c574547cab53579356641d0f190a3` |
| `apps/worker/src/workspace-runtime-guidance.ts` | `4290ff0844b2a08d16a81355df44ad803171d57aeaf4a7349a17522973f269bf` |
| `apps/worker/src/workspace-chat-decision.ts` | `93737b8119906e381d3aeb029dc56da521df5472203e4ed3001d831df88a1e72` |
| `apps/worker/runtime-guidance/AGENTS.md` | `4f851ae64c6ed506ce42388ff7c75e00a2633d6268c87a4213aad4c96ec86a44` |
| `apps/worker/runtime-guidance/SKILL.md` | `34b1a9735263e7e00c06f02bfd6b559b91fbd7144342509ef06bed0000e3b692` |
| `apps/worker/runtime-guidance/skills/rag/SKILL.md` | `e803adb71657919d7572fe73dbe504d036b5aedc92f847a1eb9836b932b51d06` |
| `apps/worker/runtime-guidance/skills/compare/SKILL.md` | `247407546cea39a7ca2462038bba36a8eca0169cf8bb88bdf0f13bde947001bb` |
| `packages/providers/src/campus-token-accounting.ts` | `c32ff7e0143e1328dff4470224212b4cb9367e6f92e0eb605f645c69194506f6` |
| `packages/providers/src/campus-tokenizer-worker.py` | `df90b7d4bc2f17f20be6df26e4b0ac808e520f188ac8dc856cf3ed9f763f9b0d` |
| `packages/db/src/knowledge-embeddings.ts` | `c936f12fd0cc70b8042baed4b88280d88e784116199335fb4c8a7d5e6e75c5fd` |
| `packages/db/src/knowledge-chunking.ts` | `9b0bbee625ffc9f95cbb182794d7a860587b3d24d2ab1e9c2e9c6a08c1d92863` |
| `apps/web/src/lib/workspace-conversation-consent.ts` | `7569b231d5c1c24c1a30cd17291df510c8005c56d9d67f91e0f5495c1af38d7c` |

## Activation and runtime verification

Only `worker` and `web` were activated with Compose `--no-deps --no-build`, worker first. The existing `compose.yaml` and private Compose environment were not edited. Activation used the mode-0600 release override at `/tmp/promptlab-rag-efficiency-20261116.release.yaml`. A durable mode-0600 copy is now at `~/MPM-Honda/.promptlab-rollout-private/rag-efficiency-20261116.release.yaml` (SHA-256 `9e776ee34c493863c22022fc943dbb9cb4e65a308c3d41532ebe95cac4c25d6e`; parent directory mode 0700). Future Compose commands can use the durable file with this verified invocation:

```sh
docker compose --project-name promptlab --project-directory ~/MPM-Honda/pbkk --env-file ~/MPM-Honda/.promptlab-rollout-private/compose.env -f ~/MPM-Honda/pbkk/compose.yaml -f ~/MPM-Honda/.promptlab-rollout-private/rag-efficiency-20261116.release.yaml config --images
```

| Service | Release tag | Active immutable image ID | Active container ID |
| --- | --- | --- | --- |
| Web | `promptlab-web:rag-efficiency-20261116` | `sha256:b1c11e0115d8f10c134d8a3f1ecb7e8f183530b5a67bd49cdde1b7523132bd5e` | `cdd548792bf4afdc069ca181352ed395710b3458b88e2152b6f2b4274e09b929` |
| Worker | `promptlab-worker:rag-efficiency-20261116` | `sha256:ec2753975dc99d1250802709122d6dcc566599bc29a19598fab4787efd33b50f` | `4b50ab7a586b8b97467986abe6f779980aed7617cdc3b216f8477e4fef4e2fff` |

Immediate rollback tags remain pinned to the previous running images:

- `promptlab-web:rollback-rag-20261116T160504Z` → `sha256:2db09e79422c8b15365f27ea40ddcaf9b5a99a582413ec03c951b9cea316231f`
- `promptlab-worker:rollback-rag-20261116T160504Z` → `sha256:aa77fbc6a0ba0933c201c09051b404aae4ae6bd82fe11378bb9b20799ade031c`

Both active containers are healthy. Web readiness at `10.28.67.76:3000/api/health/ready` returned HTTP 200. Worker readiness at port 3001 returned HTTP 200 from inside the worker and from the web container over the Compose network; port 3001 is not published on the host. PostgreSQL and Redis stayed healthy on their original container IDs. All six Redis queue states were zero, and the database had zero nonterminal runs. No migration or reindex ran.

Web and worker still share `promptlab_app-data` at `/var/lib/promptlab/data` and `promptlab_provider-ledger-data` at `/var/lib/promptlab/provider-ledger`. Both retain the read-only `/run/promptlab-codex` mount. The private Compose environment hash and mode remained `4c794e92db0a3b129dac4ae527eea9a13a1a53bf5b660c708f7f3fea7bf71808` / `0600`; its parent remains `0700`. `compose.yaml` remained `098afb6c67de21f6b3345a9e7c2d356d16462faad0683f3f304bc78eeccfb462` / `0644`; `.env.container` remained `a2424e1141fb764b24344cb69d9ce6b20d32fbc0eb416d9854b62d685fe01631` / `0600`. Final Docker free space was 25,279,574,016 bytes, above the 10 GiB reserve.

The active worker reports `qwen3:14b`, tokenizer mode `off`, context 16,384, input budget 12,288 UTF-8/framing upper-bound units (not tokenizer-measured tokens), output ceiling 8,000, reserve 1,024, and admission limits of 1 active / 4 queued. The shared admission directory is `/var/lib/promptlab/provider-ledger/campus-admission`.

## Bounded live planner smoke

One serial live request ran through the active worker's `CampusChatProvider` and shared admission path. Its prompt came from the existing `production_builder` for synthetic fixture case `konflik-versi`; its conservative UTF-8/framing input-budget upper-bound estimate was 10,370 units (not tokenizer-measured tokens) and the request output cap was 128. The production planner parser accepted the response as `get_source`. Gateway-reported usage was 2,510 input tokens and 60 output tokens; provider latency was 2,118 ms. Usage completeness was reported as partial. Prompt and completion text were not emitted.

This confirms a bounded planner action and parser path. It does not establish full target-answer quality. The earlier synthetic numeric-table answer-quality failure remains a fixture result, not a production pass. No other live Qwen calls were made.

## Limitations and cleanup

Exact tokenizer mode remains off; tokenizer assets, Python tokenizer execution, and gateway template attestation are unavailable. No gateway GPU/VRAM or OOM claim is made. Qwen remains behind the Senopati gateway; the unrelated Braincare vLLM service was not touched.

The specified UUID test URL file was absent and no local Docker container matched its UUID, so no test or production container was removed.
