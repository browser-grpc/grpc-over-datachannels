# 13. Authenticate and authorize

A missing token gives UNAUTHENTICATED. Valid credentials without the required scope give PERMISSION_DENIED.

From the repository root with Node 22+ and protoc, run

```sh
node --test js/test/rendezvous.test.js
```

Look for `under-scoped token`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Follow examples/rendezvous-auth/README.md to try passkeys on localhost. Compare the two rejection codes.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
