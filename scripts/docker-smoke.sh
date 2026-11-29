#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: docker-smoke.sh IMAGE}
fixture=$(mktemp -d)
container="inpx-smoke-${RANDOM}-$$"
volume="${container}-data"
cleanup() {
  docker rm -f -v "$container" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -rf -- "$fixture"
}
trap cleanup EXIT

cat >"$fixture/smoke.fb2" <<'FB2'
<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <genre>sf</genre><author><first-name>Docker</first-name><last-name>Smoke</last-name></author>
    <book-title>Docker smoke fixture</book-title><lang>en</lang>
  </title-info></description>
  <body><section><p>A fixture book for the container test.</p></section></body>
</FictionBook>
FB2

docker volume create "$volume" >/dev/null
start_container() {
  docker run -d --name "$container" -p 127.0.0.1::3000 \
    --mount "type=volume,source=$volume,target=/app/data" \
    --mount "type=bind,source=$fixture,target=/smoke-books,readonly" \
    "$image" >/dev/null
}

start_container
for ((attempt = 0; attempt < 120; attempt++)); do
  if SMOKE_ADMIN_PASSWORD=$(docker exec "$container" cat /app/data/.initial-admin-password 2>/dev/null) &&
      [ -n "$SMOKE_ADMIN_PASSWORD" ]; then
    break
  fi
  sleep 1
done
export SMOKE_ADMIN_PASSWORD
if [ -z "$SMOKE_ADMIN_PASSWORD" ]; then
  docker logs "$container" >&2
  exit 1
fi

run_probe() {
  local address
  address=$(docker port "$container" 3000/tcp)
  if ! node scripts/docker-smoke.mjs "$1" "http://$address"; then
    docker logs "$container" >&2
    return 1
  fi
}

run_probe seed
docker stop --time 30 "$container" >/dev/null
docker rm -v "$container" >/dev/null
start_container
run_probe check
