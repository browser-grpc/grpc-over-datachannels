# 07. Bidirectional streaming

The client and server can both send streams. Echo responds as each input arrives.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/echo_demo.js
```

Look for `x, y`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Add a third message and check ordering. What happens if the client stops reading early?

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
