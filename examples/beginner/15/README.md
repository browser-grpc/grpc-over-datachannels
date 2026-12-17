# 15. Publish and subscribe

A broker filters events by tags before delivering them to a subscriber. Here three published events yield two matching deliveries.

From the repository root with Node 22+ and protoc, run

```sh
node js/examples/eventbus_demo.js
```

Look for `subscriber got: #1 order-1, #3 order-2`. If a file is missing, check your working directory and [setup](../../../QUICKSTART.md).

**Try it** — Change the subscriber filter in js/examples/eventbus_demo.js and predict the matching sequence numbers.

[All lessons](../../../EXAMPLES.md) · [Troubleshooting](../../../docs/TROUBLESHOOTING.md)
