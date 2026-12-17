# 09. Deadlines and cancellation

A timeout limits how long the caller waits. An AbortSignal lets a caller stop sooner. A deadline of zero expires before sending.

From the repository root with Node 22+ and protoc, run

```sh
node --test js/test/deadline.test.js
```

Look for `deadline exceeded`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Compare a zero timeout with 1000 milliseconds. Inspect the AbortController examples in js/test/echo.test.js.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
