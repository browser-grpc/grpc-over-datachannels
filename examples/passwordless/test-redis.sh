#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
name=grpc-dc-redis-$$
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --name "$name" -p 127.0.0.1::6379 redis:7.4-alpine >/dev/null
export AUTH_TEST_REDIS=redis://$(docker port "$name" 6379/tcp)
for i in $(seq 1 30); do
  if docker exec "$name" redis-cli ping | grep -q PONG; then break; fi
  sleep 1
done
node --test examples/passwordless/auth.test.mjs
AUTH_MANAGED=1 node browser-test/passwordless.test.mjs
