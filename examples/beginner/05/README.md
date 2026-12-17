# 05. Server streaming

One request specifies a count. The handler yields that many responses. The client reads until end of stream.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/echo_demo.js
```

Look for `tick#0, tick#1, tick#2`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Try counts 1 and 0. An empty stream can still finish successfully.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
