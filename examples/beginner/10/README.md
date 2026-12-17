# 10. Call a native peer

The test runs a local WebRTC-Direct peer. For a browser client, run node examples/starter/server.mjs and open http://localhost:8080/.

From the repository root with Node 22+ and protoc, run

```sh
node --test --test-name-pattern='generated Echo' js/test/webrtc_direct.test.js
```

Look for `generated Echo`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Press Run Echo calls and compare the replies with lesson 1. Stop the server with Ctrl+C.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
