# Environment-only provider/model selection — implementation and release record

**Date:** 2026-11-17
**Status:** Released to RTX on 2026-11-17. Local verification, additive migration 0005, targeted activation, and post-deploy health/configuration checks passed.

## Final change

Settings now lets a user choose an optimizer provider and model for a project. The Workspace composer and prompt editor use the saved project selection. The current choices are Senopati/Campus Gateway, OpenAI, Anthropic, Google Gemini, and DeepSeek. Project defaults are stored in the database; new runs freeze the provider, model, connection ID, and credential fingerprint they use. Changing a project default affects later runs, while legacy Campus runs retain their saved model. A present but malformed frozen selection fails closed instead of silently switching to Campus.

Provider credentials remain server-environment-only. The UI has no key-entry field; settings responses expose configured status and safe model metadata, never key values. A provider without its key is marked unconfigured and cannot be selected or dispatched. Connection checks are explicit user actions and make one bounded request. A configured default model is only an initial choice; a configured `*_MODELS` list is the allow-list.

## Environment names and server configuration

The project-root `.env` file exists in the local checkout. The deployment lane inspected it in memory and emitted presence booleans only: Campus API key/model are configured; the OpenAI, Anthropic, Gemini, and DeepSeek API key/model variables are not configured; SSH host/user/password fields are present. No values are included here. This is local configuration evidence, not remote readiness. The application-side settings resolver is `apps/web/src/lib/server/optimizer-settings.ts`; the direct API provider environment-name mapping is in `packages/providers/src/api-model-provider.ts`, and the Campus mapping is in `packages/providers/src/optimizer-provider.ts`.

| Provider | API key | Default model | Optional model allow-list |
| --- | --- | --- | --- |
| Senopati / Campus Gateway | `PROMPTLAB_CAMPUS_API_KEY` | `PROMPTLAB_CAMPUS_MODEL` | `PROMPTLAB_CAMPUS_MODELS` |
| OpenAI | `PROMPTLAB_OPENAI_API_KEY` | `PROMPTLAB_OPENAI_MODEL` | `PROMPTLAB_OPENAI_MODELS` |
| Anthropic | `PROMPTLAB_ANTHROPIC_API_KEY` | `PROMPTLAB_ANTHROPIC_MODEL` | `PROMPTLAB_ANTHROPIC_MODELS` |
| Google Gemini | `PROMPTLAB_GEMINI_API_KEY` | `PROMPTLAB_GEMINI_MODEL` | `PROMPTLAB_GEMINI_MODELS` |
| DeepSeek | `PROMPTLAB_DEEPSEEK_API_KEY` | `PROMPTLAB_DEEPSEEK_MODEL` | `PROMPTLAB_DEEPSEEK_MODELS` |

No secret values are recorded. Provider keys and runtime overrides are maintained in the server-side ~/MPM-Honda/.promptlab-rollout-private/compose.env; the durable provider overlay contains interpolation only. The active durable provider overlay is ~/MPM-Honda/.promptlab-rollout-private/env-provider-20261117.release.yaml (mode 0600, SHA-256 64034c2275a3fcd7a9c8d44836a4ff10bd443a9721b42944b171c52e97fa0389).

## Scope and limits

- Workspace RAG source content remains restricted to Campus. A Campus source permission cannot authorize sending selected source content to an OpenAI optimizer; the worker checks the frozen source manifest and current source state before optimizer egress. The selection change does not enable RAG source egress to the other providers.
- Serialized request size uses a conservative UTF-8 byte and framing upper bound for rejection checks. It is not a tokenizer measurement and is not reported as provider usage.
- No native strict tool-schema parity is asserted across the providers.
- This change does not establish a resolution for gateway 504 or out-of-memory incidents.

## Review fixes included

The provider/model review pass made frozen selection resolution fail closed, added same-origin checks to settings writes and connection checks, returned `modelListConfigured` and a current safe connection status/timestamp, corrected the not-yet-deployed migration's enum order, and recorded generic optimizer metrics while retaining Campus-compatible metrics. It also added a regression check for Campus permissions being insufficient for OpenAI source egress.

The mobile composer status/actions overlap found in an earlier local pass was addressed with a mobile-only grid layout. A focused CSS probe reported no overlap at 390 px and preserved the desktop flex layout at 1280 px. This probe is not a substitute for the pending final local verification report.

Next.js was upgraded from affected 16.4.3 to patched 16.4.5 for GHSA-mfr8-8qww-v76h / CVE-2026-119790. The focused advisory query for 16.4.5 found no advisory; the post-upgrade production build passed without the prior security warning.

## Verification evidence available so far

These are separate lane reports. Their test groups may overlap and are listed independently; they are not added into a combined count.

- **Post-review fixes:** 29 tests across 8 files; the optimizer model-picker UI group passed 5 tests. Web and worker typechecks, scoped Prettier and whitespace checks, a disposable PostgreSQL 16 enum-order probe, and a production build on Next.js 16.4.5 passed. Static generation completed 15/15.
- **Backend integration:** 64 tests across 6 focused files; contracts, DB, providers, web, and worker typechecks passed. The backend report describes safe settings responses, model validation, run creation, and worker snapshot resolution.
- **Frontend selection flow:** 17 tests across 2 files; web typecheck, focused ESLint, formatting, and scoped diff checks passed.
- **Provider adapters:** 43 tests; provider typecheck and scoped formatting passed. No live provider call was made in this lane.
- **Security update:** frozen offline lockfile consistency passed; installed Next.js reported 16.4.5 and the production build passed compilation, TypeScript, and 15/15 static pages.

The final local verifier reported GO for the browser, build, migration, and typecheck gates in /tmp/fp-pbkk-final-local-verification-ready.md. The separate RTX rollout evidence is recorded in /tmp/fp-pbkk-provider-rollout-final.md.

## Deployment, release, and rollback

**Released and health-verified on RTX 10.28.67.76.** The project directory is ~/MPM-Honda/pbkk. The release used the candidate web image sha256:790f8c53f843be2d9838d3a9736ec90d93ecf7e22fb07ddb34b87cd040737549 and worker image sha256:10c22a6233b4172f114362b6b1cf0a8ad684f06c7532c5ea6e865d62ea377566. Compose activated only worker and web with up -d --no-deps --no-build; PostgreSQL and Redis retained their original container IDs and healthy status.

Migration 0005_great_longshot (SHA-256 6f8376f297531860d3cb48bdb0be4779fdbff11aa6df1e835bf15422314c142d) was applied once. The Drizzle journal gained only that entry, earlier entries remained unchanged, and the project provider default and existing project selections are Campus. A later verification confirmed the journal and skipped re-running the migration.

Post-deploy Docker health and HTTP readiness passed: web /api/health/ready returned 200 and worker :3001/health/ready returned 200. A safe optimizer settings GET returned campus_gateway / qwen3:14b; Campus was configured and OpenAI, Anthropic, Gemini, and DeepSeek were unconfigured. No API key values appeared in the response. A same-origin invalid-project PUT returned 400, while a cross-origin PUT returned 403. The provider-check POST and paid/live inference were not called.

Before activation, all six BullMQ states and all six active database run states had count zero. Docker free space after release was 21,580,488,704 bytes, above the 10 GiB reserve. The protected Compose files and private environment files retained their recorded hashes and modes. mpm-spedo-app-prod remained exited; Braincare IDs and states were unchanged. The known temporary candidate context was removed after health verification.

The provider overlay is ~/MPM-Honda/.promptlab-rollout-private/env-provider-20261117.release.yaml (mode 0600, SHA-256 64034c2275a3fcd7a9c8d44836a4ff10bd443a9721b42944b171c52e97fa0389). Provider keys remain in the server-side ~/MPM-Honda/.promptlab-rollout-private/compose.env; no key values are recorded here.

A durable rollback overlay at ~/MPM-Honda/.promptlab-rollout-private/env-provider-rollback-20261117.release.yaml (mode 0600, SHA-256 1de7d94de21397a685f06e96a774026b4a7a1660fc26df0bba8dad31818fcef0) pins the original immutable web image sha256:b1c11e0115d8f10c134d8a3f1ecb7e8f183530b5a67bd49cdde1b7523132bd5e and worker image sha256:ec2753975dc99d1250802709122d6dcc566599bc29a19598fab4787efd33b50f. To roll back only these two services while retaining the additive schema, run:

~~~sh
docker compose --project-name promptlab --project-directory ~/MPM-Honda/pbkk --env-file ~/MPM-Honda/.promptlab-rollout-private/compose.env \
  -f ~/MPM-Honda/pbkk/compose.yaml \
  -f ~/MPM-Honda/.promptlab-rollout-private/rag-efficiency-20261116.release.yaml \
  -f ~/MPM-Honda/.promptlab-rollout-private/env-provider-20261117.release.yaml \
  -f ~/MPM-Honda/.promptlab-rollout-private/env-provider-rollback-20261117.release.yaml \
  up -d --no-deps --no-build worker web
~~~

Workspace RAG source egress remains Campus-only. This release does not claim a resolution for gateway 504 or out-of-memory incidents. PostgreSQL, Redis, volumes, shared Codex paths, and app data were preserved.

## Evidence sources

- `/tmp/fp-pbkk-model-backend-result.md`
- `/tmp/fp-pbkk-model-review-fixes-result.md`
- `/tmp/fp-pbkk-model-mobile-fix-result.md`
- `/tmp/fp-pbkk-next-security-result.md`
- Final local verification: /tmp/fp-pbkk-final-local-verification-ready.md
- Final RTX rollout: /tmp/fp-pbkk-provider-rollout-final.md
- Updated deployment status: /tmp/fp-pbkk-env-provider-deployment.md
