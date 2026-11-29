# Eliza Connect oracle

The golden peer for the Connect coverage program
(docs/connect-spike.md): the official `connect-go`
handler for `eliza.v1.ElizaService` (Say / SayMany /
Chat) over plain Connect HTTP, with upstream-demo
behavior. Our transports and gateways are tested
differentially against this backend — never only
against our own generated server.

```sh
go build -o /tmp/eliza-oracle .
/tmp/eliza-oracle 127.0.0.1:18099
curl -X POST localhost:18099/eliza.v1.ElizaService/Say \
  -H 'Content-Type: application/json' \
  -d '{"sentence":"hello"}'
# {"sentence":"You said: hello"}
```

`gen/` is protoc output (protoc-gen-go +
protoc-gen-connect-go) from `eliza.proto`; regenerate
with both plugins on PATH. The differential harness
(same connect-es client over official HTTP transport
vs data-channel transport) lives with the transports
it exercises; see docs/connect-spike.md.
