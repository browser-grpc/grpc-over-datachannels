// Kafka differential (JS): the same scenario through both
// form factors against the same broker — proxy-produced
// records must read back identically through the in-process
// native client, and vice versa.
//
// Env-gated: KAFKA_E2E_BROKER=host:port (broker),
// KAFKA_E2E_PROXY_ADDR=host:port (kafka_proxy --tcp), and
// GRPC_DC_KAFKA_NATIVE_ADDON=kafka_native_addon.node (see
// scripts/kafka-e2e.sh / `make test-kafka`). Skipped
// otherwise.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Channel } from "../index.js";
import { consume, dec, enc, makeTopic, sleep, tcpChannelForAddr } from "./kafka_helpers.js";
import { KafkaClient } from "../src/kafka_grpc_dc.js";
import { KafkaNativeClient } from "../src/kafka_native.js";
import {
  Acks,
  DeleteTopicsRequest,
  CloseShareGroupRequest,
  DescribeShareGroupsRequest,
  EndTransactionRequest,
  OpenProducerRequest,
  OpenShareGroupRequest,
  ProduceRequest,
  Record,
  ShareAckEntry,
  ShareAckRequest,
  SharePollRequest,
} from "../src/kafka_pb.js";

const BROKER = process.env.KAFKA_E2E_BROKER ?? "";
const PROXY_ADDR = process.env.KAFKA_E2E_PROXY_ADDR ?? "";
const SKIP = !BROKER || !PROXY_ADDR;

function proxyClient() {
  const dc = tcpChannelForAddr(PROXY_ADDR);
  return { client: new KafkaClient(new Channel(dc)), dc };
}

async function values(client, topic, offset, want, readCommitted = false) {
  const records = await consume(client, topic, offset, want, {
    maxRecords: 10, maxWaitMs: 2000, readCommitted,
  });
  return records.map(r => dec(r.value));
}

test("js differential: proxy vs native record-for-record", { skip: SKIP }, async (t) => {
  const native = new KafkaNativeClient(BROKER);
  const { client: proxy, dc } = proxyClient();
  const topic = `js-kafka-diff-${randomUUID().slice(0, 8)}`;
  t.after(async () => {
    try {
      await native.deleteTopics(new DeleteTopicsRequest({ topics: [topic], timeoutMs: 15000 }));
    } catch { /* best effort */ }
    native.close();
    dc.close();
  });

  await makeTopic(native, topic);

  // Proxy produces, native consumes.
  let produced = await proxy.produce(new ProduceRequest({
    topic,
    partition: 0,
    records: ["p1", "p2"].map((v) => new Record({ value: enc(v) })),
    acks: Acks.ACKS_ALL,
  }));
  assert.equal(produced.errorCode, 0);
  assert.deepEqual(await values(native, topic, -2, 2), ["p1", "p2"]);

  // Native produces, proxy consumes.
  produced = await native.produce(new ProduceRequest({
    topic,
    partition: 0,
    records: [new Record({ value: enc("n1") })],
    acks: Acks.ACKS_ALL,
  }));
  assert.equal(produced.errorCode, 0);
  assert.deepEqual(await values(proxy, topic, 2, 1), ["n1"]);

  // Compressed batch through the proxy, read natively.
  const payload = ["z1", "z2", "z3"];
  produced = await proxy.produce(new ProduceRequest({
    topic,
    partition: 0,
    records: payload.map((v) => new Record({ value: enc(v) })),
    acks: Acks.ACKS_ALL,
    compression: 4, // COMPRESSION_ZSTD
  }));
  assert.equal(produced.errorCode, 0);
  assert.deepEqual(await values(native, topic, 3, 3), payload);
});

test("js differential: transactional read_committed across proxy and native", { skip: SKIP }, async (t) => {
  const native = new KafkaNativeClient(BROKER);
  const { client: proxy, dc } = proxyClient();
  const topic = `js-kafka-txn-${randomUUID().slice(0, 8)}`;
  t.after(async () => {
    try {
      await native.deleteTopics(new DeleteTopicsRequest({ topics: [topic], timeoutMs: 15000 }));
    } catch { /* best effort */ }
    native.close();
    dc.close();
  });
  await makeTopic(native, topic);

  // Transactional produce through one form factor,
  // read_committed consume through the other (mirrors the
  // Python differential): committed records are visible,
  // aborted ones are not.
  async function txn(client, label, commit) {
    const opened = await client.openProducer(new OpenProducerRequest({
      transactionalId: `grpc-dc-js-diff-txn-${label}-${randomUUID().slice(0, 8)}`,
      transactionTimeoutMs: 60000,
    }));
    assert.equal(opened.errorCode, 0, String(opened.errorCode));
    const produced = await client.produce(new ProduceRequest({
      topic,
      partition: 0,
      records: [new Record({ value: enc(label) })],
      acks: Acks.ACKS_ALL,
      sessionId: opened.sessionId,
    }));
    assert.equal(produced.errorCode, 0, String(produced.errorCode));
    const ended = await client.endTransaction(new EndTransactionRequest({
      sessionId: opened.sessionId,
      commit,
    }));
    assert.equal(ended.errorCode, 0, String(ended.errorCode));
  }

  await txn(proxy, "tx-proxy-commit", true);
  await txn(proxy, "tx-proxy-abort", false);
  assert.deepEqual(await values(native, topic, -2, 1, true), ["tx-proxy-commit"]);

  await txn(native, "tx-native-commit", true);
  await txn(native, "tx-native-abort", false);
  assert.deepEqual(
    await values(proxy, topic, -2, 2, true),
    ["tx-proxy-commit", "tx-native-commit"],
  );
});

test("js differential: share groups across proxy and native (KIP-932 76/78/79)", { skip: SKIP }, async (t) => {
  // Share APIs through both form factors against one broker:
  // proxy produces, the native client share-consumes and
  // ACCEPTs; native produces, the proxy share-consumes,
  // RELEASEs, and sees redelivery. This leg requires share support.
  const native = new KafkaNativeClient(BROKER);
  const { client: proxy, dc } = proxyClient();
  const topic = `js-kafka-share-${randomUUID().slice(0, 8)}`;
  t.after(async () => {
    try {
      await native.deleteTopics(new DeleteTopicsRequest({ topics: [topic], timeoutMs: 15000 }));
    } catch { /* best effort */ }
    native.close();
    dc.close();
  });
  await makeTopic(native, topic);

  async function shareRound(client, label) {
    const group = `js-share-diff-${label}-${randomUUID().slice(0, 8)}`;
    const opened = await client.openShareGroup(new OpenShareGroupRequest({ groupId: group, topics: [topic] }));
    assert.equal(opened.errorCode, 0, "share group open");
    const session = opened.sessionId;
    assert.ok(session);
    const poll = async (want) => {
      const out = [];
      const deadline = Date.now() + 30000;
      while (out.length < want && Date.now() < deadline) {
        const resp = await client.sharePoll(new SharePollRequest({
          sessionId: session, maxRecords: 10, maxWaitMs: 500,
        }));
        assert.equal(resp.errorCode, 0);
        out.push(...resp.records);
        if (out.length === 0) await sleep(200);
      }
      return out;
    };
    // Initialize the share partition start offset before producing.
    await client.sharePoll(new SharePollRequest({ sessionId: session, maxRecords: 10, maxWaitMs: 500 }));
    return { group, session, poll, client };
  }

  async function produce(client, values) {
    const produced = await client.produce(new ProduceRequest({
      topic,
      partition: 0,
      records: values.map((v) => new Record({ value: enc(v) })),
      acks: Acks.ACKS_ALL,
    }));
    assert.equal(produced.errorCode, 0);
  }

  // Proxy produces -> native share-consumes + ACCEPT retires.
  const nativeRound = await shareRound(native, "native");
  await produce(proxy, ["s1", "s2"]);
  const first = await nativeRound.poll(2);
  assert.equal(first.length, 2, "native share delivery timed out");
  assert.deepEqual(first.map((r) => dec(r.value)), ["s1", "s2"]);
  assert.ok(first.every((r) => r.deliveryCount === 1));
  const acked = await native.shareAck(new ShareAckRequest({
    sessionId: nativeRound.session,
    entries: first.map((r) => new ShareAckEntry({ topic, partition: 0, offset: r.offset, ackType: 1 })),
  }));
  assert.equal(acked.errorCode, 0);
  const described = await native.describeShareGroups(
    new DescribeShareGroupsRequest({ groupIds: [nativeRound.group] }));
  assert.equal(described.errorCode, 0);
  await native.closeShareGroup(new CloseShareGroupRequest({ sessionId: nativeRound.session }));

  // Native produces -> proxy share-consumes, RELEASE redelivers.
  const proxyRound = await shareRound(proxy, "proxy");
  await produce(native, ["s3"]);
  const third = await proxyRound.poll(1);
  assert.equal(third.length, 1, "proxy share delivery timed out");
  assert.equal(dec(third[0].value), "s3");
  const released = await proxy.shareAck(new ShareAckRequest({
    sessionId: proxyRound.session,
    entries: [new ShareAckEntry({ topic, partition: 0, offset: third[0].offset, ackType: 2 })],
  }));
  assert.equal(released.errorCode, 0);
  const redelivered = await proxyRound.poll(1);
  assert.equal(redelivered.length, 1, "release redelivery timed out");
  assert.equal(redelivered[0].offset, third[0].offset);
  assert.equal(redelivered[0].deliveryCount, 2);
  await proxy.closeShareGroup(new CloseShareGroupRequest({ sessionId: proxyRound.session }));
});
