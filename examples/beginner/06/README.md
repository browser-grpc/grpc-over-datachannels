# 06. Client streaming

An async generator sends several messages. Finishing the generator tells the server it can return the joined result.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/echo_demo.js
```

Look for `a+b+c`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Reverse the input order. Check the joined string and the response count.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
