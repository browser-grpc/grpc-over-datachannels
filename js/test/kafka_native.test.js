// Kafka native end-to-end (JS): generated kafka_pb.js
// messages -> libkafka_native in-process via the N-API
// addon (no proxy, no gRPC hop).
//
// Env-gated: KAFKA_E2E_BROKER=host:port and
// GRPC_DC_KAFKA_NATIVE_ADDON=path to kafka_native_addon.node
// (see scripts/kafka-e2e.sh / `make test-kafka`). Skipped
// otherwise, so the plain `make test-js` run stays
// broker-free.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { newTraceContext, setTracer, traceEnd } from "../src/codec.js";
import { consumeWithTrace, produceWithTrace } from "../src/tracing.js";
import { KafkaNativeClient, KafkaNativeStream } from "../src/kafka_native.js";
import {
  Acks,
  ConsumeRequest,
  DeleteTopicsRequest,
  ListOffsetsRequest,
  MetadataRequest,
  ProduceRequest,
  Record,
} from "../src/kafka_pb.js";

import { consume, dec, enc, makeTopic, sleep, waitForPartition } from "./kafka_helpers.js";

const BROKER = process.env.KAFKA_E2E_BROKER ?? "";

test("KafkaNativeClient roundtrip", { skip: !BROKER }, async (t) => {
  const client = new KafkaNativeClient(BROKER);
  const topic = `js-kafka-native-${randomUUID().slice(0, 8)}`;
  try {
    await makeTopic(client, topic);

    const deadline = Date.now() + 15000;
    for (;;) {
      const meta = await client.metadata(
        new MetadataRequest({ topics: [topic] }));
      const ready = meta.topics.some(
        (t) => t.name === topic && t.partitions.length > 0);
      if (ready) break;
      assert.ok(Date.now() < deadline, "topic not visible");
      await sleep(250);
    }

    const starts = [];
    setTracer({
      onStart(kind, path, traceId, spanId, parentSpanId) {
        starts.push({ kind, traceId, spanId, parentSpanId });
      },
    });
    t.after(() => setTracer(null));
    const root = newTraceContext("internal", "/test.Broker/Trace");
    const produced = await produceWithTrace(client, new ProduceRequest({
      topic,
      partition: 0,
      records: ["one", "two", "three"].map(
        (v) => new Record({ value: enc(v) })),
      acks: Acks.ACKS_ALL,
    }), root);
    assert.equal(produced.errorCode, 0);

    const records = await consume(client, topic, -2, 3, { maxRecords: 10, maxWaitMs: 2000 });
    const producer = starts.find(s => s.kind === "producer");
    assert.equal(producer.parentSpanId, root.spanId);
    const values = [];
    for (const record of records) {
      await consumeWithTrace(record, ctx => {
        assert.equal(ctx.traceId, root.traceId);
        assert.equal(ctx.parentSpanId, producer.spanId);
        values.push(dec(record.value));
      });
    }
    traceEnd("internal", "/test.Broker/Trace", root, "OK");
    assert.equal(starts.filter(s => s.kind === "consumer").length, 3);
    assert.deepEqual(values, ["one", "two", "three"]);

    const latest = await client.listOffsets(new ListOffsetsRequest({
      topic, partition: 0, timestamp: -1n,
    }));
    assert.equal(latest.errorCode, 0);
    assert.equal(latest.offset, 3n);
  } finally {
    await client.deleteTopics(new DeleteTopicsRequest({
      topics: [topic], timeoutMs: 15000,
    }));
    client.close();
  }
});

test("KafkaNativeStream cleans up on early return, failure and abort", async () => {
  let cancels = 0;
  const addon = {
    streamCancel() { cancels++; },
    async streamNext() { return Uint8Array.of(1); },
  };
  const stream = new KafkaNativeStream(addon, {}, { decode: bytes => bytes[0] });
  for await (const value of stream) {
    assert.equal(value, 1);
    break;
  }
  assert.equal(await stream.next(), null);
  stream.close();
  assert.equal(cancels, 1);
  const broken = new KafkaNativeStream(addon, {}, { decode() { throw Error("decode"); } });
  await assert.rejects(broken.next(), /decode/);
  assert.equal(cancels, 2);
  const aborted = new KafkaNativeStream(addon, {}, {}, { signal: AbortSignal.abort(Error("stop")) });
  await assert.rejects(aborted.next(), /stop/);
  assert.equal(cancels, 3);
});

test("KafkaNativeClient interrupts idle reads on close, deadline and abort",
  { skip: !BROKER, timeout: 30000 }, async (t) => {
    const owner = new KafkaNativeClient(BROKER);
    const topic = "js-kafka-idle-" + randomUUID().slice(0, 8);
    t.after(async () => {
      try { await owner.deleteTopics(new DeleteTopicsRequest({ topics: [topic], timeoutMs: 15000 })); }
      finally { owner.close(); }
    });
    await makeTopic(owner, topic);
    const request = new ConsumeRequest({ topic, offset: 0n, maxWaitMs: 1000 });
    const stream = owner.consume(request);
    const pending = stream.next();
    await assert.rejects(stream.next(), /read already pending/);
    await sleep(40);
    stream.close();
    globalThis.gc?.();
    assert.equal(await pending, null);
    await assert.rejects(owner.consume(request, { timeout: 100 }).next(), /deadline exceeded/);
    const controller = new AbortController();
    const aborted = owner.consume(request, { signal: controller.signal }).next();
    controller.abort(Error("stop"));
    await assert.rejects(aborted, /stop/);
    assert.equal(await waitForPartition(owner, topic), 0n);
    const client = new KafkaNativeClient(BROKER);
    const reader = client.consume(request);
    const last = reader.next();
    await sleep(40);
    client.close();
    globalThis.gc?.();
    assert.equal(await last, null);
    assert.equal(await reader.next(), null);
  });
