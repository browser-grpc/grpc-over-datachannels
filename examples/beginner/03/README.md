# 03. Generate a client

Install protoc. The plugin writes message codecs and a service client. Run this again after a schema change.

From the repository root with Node 22+ and protoc, run

```sh
mkdir -p out && protoc -I proto --plugin=protoc-gen-grpc-dc-js=bin/protoc-gen-grpc-dc-js --grpc-dc-js_out=out proto/echo.proto && grep 'class EchoClient' out/echo_grpc_dc.js
```

Look for `class EchoClient`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Use greeting.proto from lesson 2 and inspect out/greeting_pb.js for your new field.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
