# 04. Implement a handler

Open js/examples/echo_demo.js. The unary handler receives a decoded request. Its return value is an EchoResponse.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/echo_demo.js
```

Look for `echo: hello`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Change the server prefix. Confirm that the client sees the new prefix without changing the schema.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
