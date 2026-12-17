# 12. Reach a peer behind NAT

ICE checks candidate paths. This local check covers candidate parsing. For real relay allocations follow examples/relay/README.md with Rust and a reachable UDP port.

From the repository root with Node 22+ and protoc, run

```sh
node --test js/test/rendezvous.test.js
```

Look for `multiple candidates`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Compare a direct call with a forced relay call. The built-in paired relay needs outbound IPv4 UDP on both ends.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
