# 16. Encode a Kafka record

First round-trip a record locally with the generated codec. No broker is involved. KAFKA.md describes the proxy for a real broker.

From the repository root with Node 22+ and protoc, run

```sh
node examples/beginner/record.mjs
```

Look for `order-42`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Change the value. Then run the proxy and set KAFKA_E2E_PROXY_ADDR before running node --test js/test/kafka.test.js.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
