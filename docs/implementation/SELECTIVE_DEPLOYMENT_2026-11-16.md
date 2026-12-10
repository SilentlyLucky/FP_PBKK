# Selective web and worker deployment

## Rollout 20261116T071335Z-687542c9

Status: **activated and verified** on 2026-11-16. The earlier worker was stopped with SIGINT at PID 6155 after its descendant tree showed no SSH/SCP/deployment mutation; the process exited before this rollout continued.

### Release scope and evidence

- Remote source: `~/MPM-Honda/pbkk` (no Git metadata).
- Compose project: `promptlab`; only `web` and `worker` were recreated with `--no-deps --no-build`.
- Local manifest SHA-256: `858a032df3cdc0933104f92c04f81f1f450204eb7ca5014fce59c56be2ceddbe`; source archive SHA-256: `ebef0c31d5b20fe79623028c5503c829b4e66777f8984fc2b13ef24c0b3cc6ab`.
- All 35 manifested remote source hashes matched after activation. The two reviewed egress artifacts still matched SHA-256 `929145b65d9fa1acf534af79d0994892182f862012e5cf46ea141141b1479734` and `dec9fe67937ea94b2d88bc8f198ccf9ae3a28ad1af3368cfabc059ca27d1986c`.
- Candidate images: web `sha256:2db09e79422c8b15365f27ea40ddcaf9b5a99a582413ec03c951b9cea316231f`; worker `sha256:aa77fbc6a0ba0933c201c09051b404aae4ae6bd82fe11378bb9b20799ade031c`.
- Running containers are healthy and readiness returned HTTP 200: web `4c96acbf487628552ca0dd99d839e355fc2cc40a7897079aff6873b559cd8318`; worker `ac48e6b644e17ff8a25b68e69cde931aeea087aa2e0b826be6be43781df5d548`.
- Web remains published at `10.28.67.76:3000`. PostgreSQL and Redis kept their original container IDs and remain healthy. All other 17 container identities match the pre-activation snapshot.
- Redis queue states are all zero (`active`, `delayed`, `paused`, `prioritized`, `wait`, `waiting`). Web and worker still share `/var/lib/docker/volumes/promptlab_provider-ledger-data/_data` mounted at `/var/lib/promptlab/provider-ledger`.
- Runtime effective limits: Qwen `qwen3:14b`; input 12,288; context 16,384; reserve 1,024; output ceiling 8,000; Workspace output 2,048; active 1; queued 4; optimizer timeout 150,000 ms; shared admission directory `/var/lib/promptlab/provider-ledger/campus-admission`.
- The ordinary Compose file has build definitions without explicit image names; the running refs confirmed its generated `promptlab-web:latest` and `promptlab-worker:latest` tags. Those tags now point to the verified candidates. Rollback tags remain `promptlab-web:rollback-20261116T071335Z-687542c9` and `promptlab-worker:rollback-20261116T071335Z-687542c9`.
- Protected remote `compose.yaml`, `.env.container`, and Compose env hashes/modes match the pre-rollout metadata. The private Compose env remains mode 0600.
- Final available disk: 26.57 GiB on a 99% full volume; the 10 GiB reserve was maintained. No pruning was run.
- Runtime checks imported provider/workspace policy code and read settings only. No live inference, migrations, reindex, campaign, or model service change was run.

### Rollback

Remote backup: `~/MPM-Honda/pbkk-rollout-backups/selective-web-worker-20261116T071335Z-687542c9` (directory mode 0700; files mode 0600). It contains `affected-files.tar.gz` with the 25 original files and `absent-files.txt` with the 10 paths that did not exist before this rollout.

To restore source and the old services, extract the original-file archive into the source directory, remove only the paths listed in `absent-files.txt`, then run Compose with `rollback-images.override.yaml` for `web worker` using `up -d --no-deps --no-build`. Repoint `promptlab-web:latest` and `promptlab-worker:latest` to the old image IDs below so ordinary startup remains on the rollback release. Do not remove the backup or shared provider-ledger data.

- Old web image: `sha256:467e37ebb0acda001e1debc4dfbb9d2634b81d324bd361117f6b11f52072ad27`.
- Old worker image: `sha256:00932f9bc573851f6fe98dab6041bec09becaf9865db524e2cae45c374a7e207`.
- After rollback, verify web `/api/health/ready` and worker `/health/ready` return HTTP 200, both containers are healthy, database/Redis are healthy, and the shared ledger mount is unchanged.

### Deployed paths

The rollout delivered 35 manifested paths: 25 replaced from the protected source backup and 10 added paths that were absent before.

- `apps/web/src/app/api/projects/[projectId]/runs/route.ts` — updated from the backed-up original
- `apps/web/src/app/api/providers/route.ts` — updated from the backed-up original
- `apps/worker/src/knowledge-embedding-runtime.test.ts` — updated from the backed-up original
- `apps/worker/src/main.ts` — updated from the backed-up original
- `apps/worker/src/workspace-chat-context.test.ts` — new path; absent before rollout
- `apps/worker/src/workspace-chat-context.ts` — new path; absent before rollout
- `apps/worker/src/workspace-chat-decision.test.ts` — updated from the backed-up original
- `apps/worker/src/workspace-chat-decision.ts` — updated from the backed-up original
- `apps/worker/src/workspace-graph-context.test.ts` — new path; absent before rollout
- `apps/worker/src/workspace-graph-context.ts` — updated from the backed-up original
- `apps/worker/src/workspace-source-egress.test.ts` — new path; absent before rollout
- `apps/worker/src/workspace-source-egress.ts` — new path; absent before rollout
- `apps/worker/src/workspace-target-retrieval.test.ts` — updated from the backed-up original
- `apps/worker/src/workspace-target-retrieval.ts` — updated from the backed-up original
- `docs/evaluations/qwen3-14b-rag-fixture.md` — new path; absent before rollout
- `docs/implementation/PROVIDER_MEMORY_LIMITS.md` — new path; absent before rollout
- `docs/implementation/RAG_TOOL_LIMITS.md` — new path; absent before rollout
- `packages/agent/src/index.ts` — updated from the backed-up original
- `packages/agent/src/workspace-chat.test.ts` — updated from the backed-up original
- `packages/contracts/src/index.test.ts` — updated from the backed-up original
- `packages/contracts/src/index.ts` — updated from the backed-up original
- `packages/db/src/graph-retrieval.test.ts` — updated from the backed-up original
- `packages/db/src/graph-retrieval.ts` — updated from the backed-up original
- `packages/db/src/workspace-source-manifest.test.ts` — updated from the backed-up original
- `packages/db/src/workspace-source-manifest.ts` — updated from the backed-up original
- `packages/providers/src/bounded-response.ts` — new path; absent before rollout
- `packages/providers/src/campus-embedding.test.ts` — updated from the backed-up original
- `packages/providers/src/campus-embedding.ts` — updated from the backed-up original
- `packages/providers/src/campus-shared-admission.ts` — new path; absent before rollout
- `packages/providers/src/campus.test.ts` — updated from the backed-up original
- `packages/providers/src/campus.ts` — updated from the backed-up original
- `packages/providers/src/index.ts` — updated from the backed-up original
- `packages/tools/src/executor.test.ts` — updated from the backed-up original
- `packages/tools/src/executor.ts` — updated from the backed-up original
- `packages/tools/src/index.ts` — updated from the backed-up original

#### Exact rollback commands

Run on the deployment host. The absent-path file contains only the 10 paths that did not exist before rollout.

```sh
source=~/MPM-Honda/pbkk
backup=~/MPM-Honda/pbkk-rollout-backups/selective-web-worker-20261116T071335Z-687542c9
tar -xzf "$backup/affected-files.tar.gz" -C "$source"
while IFS= read -r path; do
  [ -z "$path" ] || rm -f -- "$source/$path"
done < "$backup/absent-files.txt"
docker compose --project-name promptlab \
  --project-directory "$source" \
  --env-file ~/MPM-Honda/.promptlab-rollout-private/compose.env \
  -f "$source/compose.yaml" \
  -f "$backup/rollback-images.override.yaml" \
  up -d --no-deps --no-build web worker
docker image tag sha256:467e37ebb0acda001e1debc4dfbb9d2634b81d324bd361117f6b11f52072ad27 promptlab-web:latest
docker image tag sha256:00932f9bc573851f6fe98dab6041bec09becaf9865db524e2cae45c374a7e207 promptlab-worker:latest
```

Then verify old image IDs, container health, readiness HTTP 200, database/Redis health, zero queue counts, and the shared ledger mount. Keep the rollout backup and rollback image tags.

