# Workspace chunk and resource planner test

Date: 2026-12-14 (WIB). Tested the local `vllm` worktree using isolated PostgreSQL and Redis containers on the Tailscale Qwen host, connected through an SSH tunnel. The Workspace API and worker used real Qwen3.5-9B and a verified Codex target. Input and database records were synthetic.

The first 10,144-character run exposed a failure when the original prompt ended in whitespace: the tool schema trimmed it before the mandatory exact-prompt check. The target tool schema now preserves whitespace, rejects whitespace-only prompts, and has a regression test. The repeated run succeeded and returned `42`.

For a repeated 10,775-character synthetic input, two application runs used the same code and input. Each made 25 optimizer calls and returned `42`; the target input retained the synthetic background fact and was 10,017 characters. Timing is from run events and includes network and scheduler overhead.

| Test | Limit | Optimizer stage | Entire run | Batches |
| --- | ---: | ---: | ---: | ---: |
| Parallel | 2 | 40.145 s | 50.526 s | 6 |
| Serial | 1 | 67.672 s | 83.224 s | 12 |

This is one paired example, not a general throughput claim or a comprehensive semantic evaluation. In an additional run, deliberately removing host telemetry caused all scheduler decisions to use concurrency 1, and the run still returned `42` with the original prompt.

After the user selected GPT-6 Luna, a separate real API-to-worker run used `gpt-6-luna` as target with Qwen3.5-9B as optimizer. Its 8,979-character input produced a candidate of 8,221 characters, retained the checked background fact, and returned `42`. It took 69.829 seconds end-to-end, made 21 optimizer calls, and the agent selected concurrency 1. It is not a paired benchmark with the earlier GPT-6.1 Sol runs.

The browser fixture suite did not pass: its first test expected `Senopati siap`, but the current UI showed that the optimizer model needed verification and the fixture reported an unexpected request. A subsequent real-provider browser attempt stalled while loading provider status. It was interrupted at the user's request. The successful real-provider runs above were submitted through the actual application API, not through the browser UI.

The chunk path is currently limited to runs without selected sources, without automatic target effort selection, and at most 24 chunks. Host monitoring was exercised in a native worker with `ssh`, `sshpass`, and an existing trusted SSH host key. Monitoring for containerized workers and a full real-provider browser flow were not established by these measurements.
