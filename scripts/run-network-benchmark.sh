#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(docker build -q -f scripts/benchmark.Dockerfile .)
docker run --rm --network none --cap-add NET_ADMIN --cap-add SYS_ADMIN \
  --security-opt apparmor=unconfined --sysctl net.ipv4.ip_forward=1 "$image"
