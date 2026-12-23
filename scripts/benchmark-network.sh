#!/usr/bin/env bash
# Use a disposable container. The shared fixture checks for --network none.
set -euo pipefail
source scripts/cgnat-network.sh
umask 077
dir=$(mktemp -d)
trap 'jobs -pr | xargs -r kill 2>/dev/null || true' EXIT
password=$(openssl rand -hex 24)
cat >"$dir/relay.conf" <<EOF
listening-ip=11.20.0.1
relay-ip=11.20.0.1
listening-port=3478
realm=fixture
lt-cred-mech
user=test:$password
no-tls
no-dtls
no-cli
no-tcp-relay
relay-threads=1
denied-peer-ip=0.0.0.0-255.255.255.255
allowed-peer-ip=11.20.0.1
pidfile=$dir/turn.pid
EOF
ip netns exec wan turnserver -c "$dir/relay.conf" >"$dir/turn.log" 2>&1 &
for _ in {1..100}; do
  if ip netns exec wan ss -Hlnut 'sport = :3478' | grep -q '^tcp'; then break; fi
  sleep 0.1
done
shell=$(find /opt/ms-playwright -type f \( -name headless_shell -o -name chrome-headless-shell \) |head -1)
test -x "$shell"
for ns in subscriber reader; do
  printf '#!/bin/bash\nexec ip netns exec %q %q "$@"\n' "$ns" "$shell" >"$dir/$ns"
  chmod 700 "$dir/$ns"
done
echo "$password" > "$dir/password"
node browser-test/network-bench.mjs "$dir"
