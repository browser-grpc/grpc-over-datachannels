// Kafka proxy end-to-end: generated JS client -> Rust kafka_proxy
// (--tcp) -> Apache Kafka / Redpanda.
//
// Env-gated: set KAFKA_E2E_PROXY_ADDR=host:port of a running
// kafka_proxy (see scripts/kafka-e2e.sh / `make test-kafka`).
// Skipped otherwise, so the plain `make test-js` run stays
// broker-free.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Channel, StatusCode } from "../index.js";
import { consume, dec, enc, makeTopic, sleep, tcpChannelForAddr } from "./kafka_helpers.js";
import { http2Channel } from "../src/http2.js";
import { KafkaClient } from "../src/kafka_grpc_dc.js";
import {
  CloseShareGroupRequest,
  DeleteTopicsRequest,
  DescribeGroupsRequest,
  GroupSubscribeRequest,
  ListOffsetsRequest,
  OpenShareGroupRequest,
  ProduceRequest,
  Record,
  ShareAckEntry,
  ShareAckRequest,
  SharePollRequest,
} from "../src/kafka_pb.js";

test("Kafka fixtures wait for every leader before the first write", async () => {
  const seen = [];
  const client = {
    async createTopics() { return { results: [{ errorCode: 0 }] }; },
    async listOffsets({partition}) {
      seen.push(partition);
      return { errorCode: partition === 1 && seen.length === 2 ? 3 : 0, offset: 0n };
    },
  };
  await makeTopic(client, "fresh", 2);
  assert.deepEqual(seen, [0, 1, 1]);
  client.listOffsets = async () => ({ errorCode: 29 });
  await assert.rejects(makeTopic(client, "denied"), /unexpected ListOffsets error 29/);
});

const PROXY_ADDR = process.env.KAFKA_E2E_PROXY_ADDR ?? "";
// HTTP/2 ingress (stock gRPC transport -> grpc-dc-proxy ->
// kafka_proxy --webrtc-direct): authority of the bridge.
const HTTP2_ADDR = process.env.KAFKA_E2E_HTTP2_ADDR ?? "";

async function makeClient(t) {
  const dc = tcpChannelForAddr(PROXY_ADDR);
  const client = new KafkaClient(new Channel(dc));
  const topic = `js-kafka-e2e-${randomUUID().slice(0, 16)}`;
  // Register cleanup first: if setup fails below, the socket
  // must still close or the test process never exits.
  t.after(async () => {
    try {
      await client.deleteTopics(new DeleteTopicsRequest({ topics: [topic] }));
    } catch {
      /* best effort */
    }
    dc.close();
  });
  await makeTopic(client, topic);
  return { client, topic };
}

async function produce(client, topic, values) {
  const offsets = [];
  for (const value of values) {
    const resp = await client.produce(
      new ProduceRequest({
        topic,
        partition: 0,
        records: [new Record({ key: enc(`k-${value}`), value: enc(value) })],
      }),
    );
    assert.equal(resp.errorCode, 0);
    offsets.push(Number(resp.baseOffset));
  }
  return offsets;
}

test("kafka produce/consume roundtrip", { skip: !PROXY_ADDR }, async (t) => {
  const { client, topic } = await makeClient(t);
  assert.deepEqual(await produce(client, topic, ["v0", "v1", "v2"]), [0, 1, 2]);
  const latest = await client.listOffsets(
    new ListOffsetsRequest({ topic, partition: 0, timestamp: -1n }),
  );
  assert.equal(Number(latest.offset), 3);
  assert.equal(latest.errorCode, 0);
  const got = await consume(client, topic, 0, 3);
  assert.deepEqual(got.map((r) => dec(r.value)), ["v0", "v1", "v2"]);
  assert.deepEqual(got.map((r) => dec(r.key)), ["k-v0", "k-v1", "k-v2"]);
});

test("kafka per-partition ordering", { skip: !PROXY_ADDR }, async (t) => {
  const { client, topic } = await makeClient(t);
  const values = Array.from({ length: 10 }, (_, i) => `seq-${String(i).padStart(2, "0")}`);
  assert.deepEqual(await produce(client, topic, values), values.map((_, i) => i));
  const got = await consume(client, topic, 0, 10);
  assert.deepEqual(got.map((r) => dec(r.value)), values);
});

test("kafka offset resume", { skip: !PROXY_ADDR }, async (t) => {
  const { client, topic } = await makeClient(t);
  await produce(client, topic, ["a", "b", "c", "d"]);
  const first = await consume(client, topic, 0, 2);
  assert.deepEqual(first.map((r) => dec(r.value)), ["a", "b"]);
  const rest = await consume(client, topic, 2, 2);
  assert.deepEqual(rest.map((r) => dec(r.value)), ["c", "d"]);
});

test("kafka share group accept/release redelivery", { skip: !PROXY_ADDR }, async (t) => {
  // KIP-932 via the session RPCs: ACCEPT retires, RELEASE
  // redelivers with deliveryCount incremented.
  const { client, topic } = await makeClient(t);
  const group = `js-share-group-${randomUUID().slice(0, 16)}`;
  const request = new OpenShareGroupRequest({ groupId: group, topics: [topic] });
  const missing = process.env.KAFKA_E2E_SHARE_ERROR;
  if (missing) {
    await assert.rejects(client.openShareGroup(request), {
      code: StatusCode.UNIMPLEMENTED, statusMessage: missing,
    });
    t.diagnostic("Verified unsupported KIP-932: " + missing);
    return;
  }
  const opened = await client.openShareGroup(request);
  assert.equal(opened.errorCode, 0, "share group open");
  const session = opened.sessionId;
  assert.ok(session);
  // Assignment settles asynchronously (bounded in the service);
  // it may still be empty here under load. Delivery below is
  // what proves it arrived.
  assert.ok(opened.assignment);

  const poll = async (want) => {
    const out = [];
    const deadline = Date.now() + 30000;
    while (out.length < want && Date.now() < deadline) {
      const resp = await client.sharePoll(
        new SharePollRequest({ sessionId: session, maxRecords: 10, maxWaitMs: 500 }),
      );
      assert.equal(resp.errorCode, 0);
      out.push(...resp.records);
      if (out.length === 0) await sleep(200);
    }
    return out;
  };

  // A share partition's start offset is taken at its first
  // fetch; initialize it before producing.
  const init = await client.sharePoll(
    new SharePollRequest({ sessionId: session, maxRecords: 10, maxWaitMs: 500 }),
  );
  assert.equal(init.errorCode, 0);
  assert.deepEqual(init.records, []);

  await produce(client, topic, ["s1", "s2"]);
  const first = await poll(2);
  assert.equal(first.length, 2, "share delivery timed out");
  assert.deepEqual(first.map((r) => dec(r.value)), ["s1", "s2"]);
  assert.ok(first.every((r) => r.deliveryCount === 1));

  const acked = await client.shareAck(
    new ShareAckRequest({
      sessionId: session,
      entries: first.map(
        (r) => new ShareAckEntry({ topic, partition: 0, offset: r.offset, ackType: 1 }),
      ),
    }),
  );
  assert.equal(acked.errorCode, 0);
  const empty = await client.sharePoll(
    new SharePollRequest({ sessionId: session, maxRecords: 10, maxWaitMs: 500 }),
  );
  assert.equal(empty.errorCode, 0);
  assert.deepEqual(empty.records, []);

  await produce(client, topic, ["s3"]);
  const third = await poll(1);
  assert.equal(third.length, 1, "share delivery of s3 timed out");
  assert.equal(third[0].deliveryCount, 1);
  const released = await client.shareAck(
    new ShareAckRequest({
      sessionId: session,
      entries: [
        new ShareAckEntry({ topic, partition: 0, offset: third[0].offset, ackType: 2 }),
      ],
    }),
  );
  assert.equal(released.errorCode, 0);
  const redelivered = await poll(1);
  assert.equal(redelivered.length, 1, "release redelivery timed out");
  assert.equal(redelivered[0].offset, third[0].offset);
  assert.equal(redelivered[0].deliveryCount, 2);

  const closed = await client.closeShareGroup(
    new CloseShareGroupRequest({ sessionId: session }),
  );
  assert.equal(closed.errorCode, 0);
});

test("kafka subscribe cancel leaves group", { skip: !PROXY_ADDR }, async (t) => {
  const { client, topic } = await makeClient(t);
  await produce(client, topic, ["x"]);
  const group = `js-kafka-group-${randomUUID().slice(0, 12)}`;
  const stream = await client.subscribe(
    new GroupSubscribeRequest({
      groupId: group,
      topics: [topic],
      sessionTimeoutMs: 30000,
      maxPollRecords: 10,
      autoOffsetReset: "earliest",
    }),
  );
  let assigned = false;
  for await (const resp of stream) {
    if (resp.assignment?.partitions?.length) {
      assigned = true;
      break; // breaking the iteration cancels the call (RST)
    }
    if (resp.groupError) break;
  }
  assert.ok(assigned, "no assignment from subscribe");
  // The cancellation must reach the proxy, which leaves the
  // group: the member disappears from describe.
  let members = -1;
  for (let i = 0; i < 80 && members !== 0; i++) {
    const described = await client.describeGroups(
      new DescribeGroupsRequest({ groupIds: [group] }),
    );
    members = described.groups[0]?.members?.length ?? 0;
    if (members !== 0) await sleep(250);
  }
  assert.equal(members, 0);
  // The channel is still usable after the cancellation.
  const latest = await client.listOffsets(
    new ListOffsetsRequest({ topic, partition: 0, timestamp: -1n }),
  );
  assert.equal(latest.errorCode, 0);
});

test("kafka over HTTP/2 ingress", { skip: !HTTP2_ADDR }, async (t) => {
  const channel = http2Channel(HTTP2_ADDR);
  const client = new KafkaClient(channel);
  const topic = `js-kafka-http2-${randomUUID().slice(0, 16)}`;
  t.after(() => channel.endpoint.dataChannel.close());
  t.after(async () => {
    try {
      await client.deleteTopics(new DeleteTopicsRequest({ topics: [topic] }));
    } catch {
      /* best effort */
    }
  });
  await makeTopic(client, topic);
  assert.deepEqual(await produce(client, topic, ["v0", "v1", "v2"]), [0, 1, 2]);
  const got = await consume(client, topic, 0, 3);
  assert.deepEqual(got.map((r) => dec(r.value)), ["v0", "v1", "v2"]);
});

test("consume follows split batches on one subscription and closes it", async () => {
  let opened = 0, closed = 0;
  const client = {
    consume(request, { timeout }) {
      opened++;
      assert.equal(request.offset, 3n);
      assert.equal(request.maxRecords, 1);
      assert.ok(timeout > 0);
      return {
        async *[Symbol.asyncIterator]() {
          for (const record of ["a", "b", "c"]) yield { errorCode: 0, records: [record] };
          assert.fail("read past the required record count");
        },
        close() { closed++; },
      };
    },
  };
  assert.deepEqual(await consume(client, "split", 3, 3, { maxRecords: 1 }), ["a", "b", "c"]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test("consume propagates broker errors and short streams, closing both", async () => {
  let closed = 0;
  for (const errorCode of [0, 3]) {
    const client = {
      async consume() {
        return {
          async *[Symbol.asyncIterator]() { yield { errorCode, records: ["a"] }; },
          close() { closed++; },
        };
      },
    };
    await assert.rejects(consume(client, "short", 0, 2),
      errorCode ? /broker error/ : /stream ended/);
  }
  assert.equal(closed, 2);
});
