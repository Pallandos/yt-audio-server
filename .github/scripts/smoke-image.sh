#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: $0 <image>}"
token="smoke-token"
name="yt-audio-smoke-${GITHUB_RUN_ID:-local}-$$"
volume="${name}-data"
base_url=""

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && docker inspect "$name" >/dev/null 2>&1; then
    echo "Container logs:" >&2
    docker logs "$name" >&2 || true
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

check_health() {
  local body
  body="$(curl -fsS --max-time 2 \
    -H "Authorization: Bearer $token" \
    "$base_url/api/health")"
  printf '%s' "$body" | node -e '
    let input = "";
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const body = JSON.parse(input);
      if (body.ok !== true) process.exit(1);
    });
  '
}

wait_until_healthy() {
  local attempt
  for attempt in $(seq 1 30); do
    if check_health 2>/dev/null; then
      return 0
    fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" != "true" ]; then
      echo "Container exited before becoming healthy" >&2
      return 1
    fi
    sleep 1
  done
  echo "Timed out waiting for /api/health" >&2
  return 1
}

start_container() {
  docker run --detach --name "$name" \
    --volume "$volume:/data" \
    --env AUTH_TOKEN="$token" \
    --publish "127.0.0.1::26539" \
    "$image" >/dev/null

  local mapping
  mapping="$(docker port "$name" 26539/tcp | head -n 1)"
  base_url="http://127.0.0.1:${mapping##*:}"
}

docker volume create "$volume" >/dev/null
start_container
wait_until_healthy

status="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$base_url/api/health")"
if [ "$status" != "401" ]; then
  echo "Expected unauthenticated health request to return 401, got $status" >&2
  exit 1
fi

if [ "$(docker exec "$name" id -u)" = "0" ]; then
  echo "Image is running as root" >&2
  exit 1
fi

docker exec "$name" sh -c 'printf persisted > /data/smoke-marker'

docker stop --time 10 "$name" >/dev/null
if [ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" != "0" ]; then
  echo "Container did not shut down cleanly" >&2
  exit 1
fi
docker rm "$name" >/dev/null

start_container
wait_until_healthy

if [ "$(docker exec "$name" cat /data/smoke-marker)" != "persisted" ]; then
  echo "Data volume did not survive container replacement" >&2
  exit 1
fi

docker stop --time 10 "$name" >/dev/null
if [ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" != "0" ]; then
  echo "Container did not shut down cleanly" >&2
  exit 1
fi

echo "Image smoke test passed"
