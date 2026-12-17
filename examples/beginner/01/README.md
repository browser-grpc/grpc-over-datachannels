# 01. Hello, RPC

A client sends one message. A handler returns one response. Start with a memory channel so the network cannot hide a handler bug.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/echo_demo.js
```

Look for `echo: hello`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Change hello to your name. Predict the full reply before running again.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
