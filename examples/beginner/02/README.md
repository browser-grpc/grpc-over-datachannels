# 02. Write a schema

A .proto file defines the contract. Find EchoRequest and follow its message field through Unary. The field number identifies the value on the wire.

From the repository root with Node 22+ and protoc, run

```sh
cat proto/echo.proto
```

Look for `service Echo`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Copy the schema to proto/greeting.proto and add a string field with an unused number. Keep existing numbers stable.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
