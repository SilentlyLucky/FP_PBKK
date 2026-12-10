#!/usr/bin/env bash
# Run PromptLab with Docker on Linux, macOS or WSL.
#   ./tools/docker.sh          build and start (first run creates .env.container)
#   ./tools/docker.sh stop     stop containers, keep data
#   ./tools/docker.sh logs     follow web and worker logs
#   ./tools/docker.sh status   show service status
#   ./tools/docker.sh down     remove containers, keep data volumes
set -euo pipefail

cd "$(dirname "$0")/.."
ENV_FILE=.env.container
COMPOSE=(docker compose --env-file "$ENV_FILE" -f compose.yaml)
for extra in compose.workspace.yaml; do
  [ -f "$extra" ] && COMPOSE+=(-f "$extra")
done

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker tidak ditemukan. Pasang Docker Desktop atau Docker Engine dulu." >&2
  exit 1
fi

prepare_env() {
  if [ ! -f "$ENV_FILE" ]; then
    cp .env.container.example "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "Membuat $ENV_FILE dari contoh."
  fi
  if grep -q '^PROMPTLAB_POSTGRES_PASSWORD=replace-with-64-hex-characters$' "$ENV_FILE" ||
    ! grep -q '^PROMPTLAB_POSTGRES_PASSWORD=..*' "$ENV_FILE"; then
    password=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    if grep -q '^PROMPTLAB_POSTGRES_PASSWORD=' "$ENV_FILE"; then
      sed -i.bak "s/^PROMPTLAB_POSTGRES_PASSWORD=.*/PROMPTLAB_POSTGRES_PASSWORD=$password/" "$ENV_FILE"
      rm -f "$ENV_FILE.bak"
    else
      printf '\nPROMPTLAB_POSTGRES_PASSWORD=%s\n' "$password" >>"$ENV_FILE"
    fi
    echo "Password database dibuat otomatis di $ENV_FILE."
  fi
}

case "${1:-up}" in
  up)
    prepare_env
    "${COMPOSE[@]}" up -d --build --wait
    port=$(grep -E '^PROMPTLAB_WEB_PORT=' "$ENV_FILE" | cut -d= -f2)
    echo "PromptLab siap di http://127.0.0.1:${port:-3000}"
    ;;
  stop) "${COMPOSE[@]}" stop ;;
  logs) "${COMPOSE[@]}" logs -f web worker ;;
  status) "${COMPOSE[@]}" ps ;;
  down) "${COMPOSE[@]}" down ;;
  *)
    echo "Perintah tidak dikenal: $1 (pakai up, stop, logs, status, down)" >&2
    exit 1
    ;;
esac
