#!/usr/bin/env bash
# Run against a real OTLP/HTTP receiver. Only expose the ephemeral host port on loopback.
set -euo pipefail
cd "$(dirname "$0")"
image=otel/opentelemetry-collector:0.140.0@sha256:6852803128c97a37fd2bafb989a04a10e3af920737d8eee998eefdfcebc698be
tmp=$(mktemp -d)
cleanup() {
  if [[ -n ${cid:-} ]]; then docker rm -f "$cid" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
cat > "$tmp/collector.yaml" <<'YAML'
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
YAML
chmod 644 "$tmp/collector.yaml"
cid=$(docker run -d -p 127.0.0.1::4318 -v "$tmp/collector.yaml:/config.yaml:ro" "$image" --config=/config.yaml)
port=$(docker port "$cid" 4318/tcp)
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://$port/v1/traces"
for attempt in {1..100}; do
  if curl --noproxy '*' -s -o /dev/null --max-time 1 "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"; then break; fi
  sleep 0.1
done
node otlp.mjs
for attempt in {1..100}; do
  docker logs "$cid" > "$tmp/results" 2>&1
  if grep -q 'Span #3' "$tmp/results"; then break; fi
  sleep 0.1
done
node --input-type=module - "$tmp/results" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const log = readFileSync(process.argv[2], "utf8");
assert.match(log, /service.name: Str\(grpc-dc-otlp-example\)/);
const spans = log.split(/Span #\d+\n/).slice(1).map(block =>
  Object.fromEntries([...block.matchAll(/^[ ]*([A-Za-z ]+?)[ ]*:[ ]*([^\n]*)$/gm)].map(m => [m[1], m[2]])));
assert.equal(spans.length, 4);
assert.equal(new Set(spans.map(s => s["Trace ID"])).size, 1);
assert.match(spans[0]["Trace ID"], /^[0-9a-f]{32}$/);
assert.equal(new Set(spans.map(s => s.ID)).size, 4);
let parent = "";
for (const kind of ["Client", "Server", "Client", "Server"]) {
  const children = spans.filter(s => s["Parent ID"] === parent);
  assert.equal(children.length, 1);
  const [span] = children;
  assert.equal(span.Kind, kind);
  assert.equal(span["Status code"], "Ok");
  parent = span.ID;
}
console.log("OTLP_COLLECTOR_OK spans=4 traces=1 chain=Client/Server/Client/Server");
JS
