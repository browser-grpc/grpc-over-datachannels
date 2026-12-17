# 11. Exchange connection details

Signaling delivers the offer and answer before the DataChannel opens. The signaling example uses an HTTP POST.

From the repository root with Node 22+ and protoc, run

```sh
node --test js/test/signaling.test.js
```

Look for `offer in, answer out`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Follow examples/signaling/README.md and inspect the POST in browser developer tools. Look for the separate data path.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
