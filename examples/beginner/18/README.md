# 18. Check a deployment

Verify the issuer locally before deploying. Serve the client over HTTPS, configure a private signing secret and keep monitoring on loopback. Check the UDP path from a second network.

From the repository root with Node 22+ and protoc, run

```sh
node --test examples/rendezvous-auth/issuer.test.mjs
```

Look for `mints a verifiable`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Use examples/rendezvous-auth/README.md and examples/relay/README.md. Verify expired credentials fail, then rotate them and retest from outside the LAN.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
