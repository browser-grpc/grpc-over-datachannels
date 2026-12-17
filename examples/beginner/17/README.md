# 17. Recover a connection

Closing a channel interrupts the old stream. A new connection can start a new call. The application owns the resume position.

From the repository root with Node 22+ and protoc, run

```sh
node --test --test-name-pattern='disconnect interrupts' js/test/echo.test.js
```

Look for `server accepts a fresh channel`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Choose a sequence number to resume from. Explain how you would prevent duplicate side effects on retry.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
