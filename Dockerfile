# Code sandbox for model written code (math TIR, coding tests in Python, C,
# C++, JavaScript, TypeScript, SQL, Bash and Java). Built with --target
# sandbox. Kept first so the default build target stays unchanged.
FROM node:22.23.2-bookworm-slim AS sandbox-node

FROM python:3.13-slim-bookworm AS sandbox
RUN mkdir -p /usr/share/man/man1 \
  && apt-get update \
  && apt-get install --yes --no-install-recommends gcc g++ libc6-dev default-jdk-headless \
  && rm -rf /var/lib/apt/lists/*
COPY --from=sandbox-node /usr/local/bin/node /usr/local/bin/node
COPY apps/sandbox/requirements.txt /sandbox/requirements.txt
RUN pip install --no-cache-dir -r /sandbox/requirements.txt
COPY apps/sandbox/server.py /sandbox/server.py
USER 65534:65534
CMD ["python", "-I", "/sandbox/server.py"]

FROM node:22.23.2-bookworm-slim AS dependencies

ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /workspace

RUN corepack enable \
  && corepack prepare pnpm@11.1.3 --activate \
  && groupadd --gid 10001 promptlab \
  && useradd --uid 10001 --gid promptlab --create-home --shell /usr/sbin/nologin promptlab

COPY . .

RUN corepack pnpm install --frozen-lockfile
RUN corepack pnpm --filter @promptlab/web build

FROM dependencies AS app-runtime

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/lib/promptlab/data /var/lib/promptlab/provider-ledger \
  && install -o promptlab -g promptlab -m 0600 /workspace/docs/PROVIDER_SMOKE_LEDGER.json /var/lib/promptlab/provider-ledger/PROVIDER_SMOKE_LEDGER.json \
  && chown -R promptlab:promptlab /workspace/apps/web/.next /var/lib/promptlab /home/promptlab

ENV HOME=/home/promptlab \
  NODE_ENV=production \
  NEXT_TELEMETRY_DISABLED=1

USER 10001:10001

FROM app-runtime AS web
WORKDIR /workspace/apps/web
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]

FROM app-runtime AS worker
WORKDIR /workspace/apps/worker
CMD ["node", "--import", "tsx/esm", "src/main.ts"]

FROM dependencies AS migrate
ENV HOME=/home/promptlab NODE_ENV=production
USER 10001:10001
WORKDIR /workspace/packages/db
CMD ["node", "--import", "tsx/esm", "src/migrate.ts"]
