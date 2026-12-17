# 14. Observe a slow call

Tracing follows an RPC across the client and server. For a live dashboard use examples/monitoring/README.md with Go and Node.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/tracing_demo.js
```

Look for `echo.Echo/Unary`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Enable artificial packet delay. Compare the selected ICE pair RTT with the handler duration.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
