# 08. Handle an error

The handler rejects the message fail with INVALID_ARGUMENT. A status code explains why the call failed.

From the repository root with Node 22+ and protoc, run

```sh
node --test --test-name-pattern='handler error' js/test/echo.test.js
```

Look for `handler error propagates`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Send a valid message next. Check that a failed request does not close the entire channel.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
