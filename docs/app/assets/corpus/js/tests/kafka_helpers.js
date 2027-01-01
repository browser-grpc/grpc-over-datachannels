// Shared helpers for the kafka e2e suites (proxy + streams):
// one length-prefixed TCP connection presented as a
// DataChannel-like object, plus the text encoders every
// suite needs. Env gating stays in each test file.

import assert from "node:assert/strict";
import { StreamDataChannel } from "../src/stdio.js";
import { ConsumeRequest, CreateTopicsRequest, ListOffsetsRequest, NewTopic } from "../src/kafka_pb.js";
import { connect } from "node:net";

export const enc = (s) => new TextEncoder().encode(s);
export const dec = (b) => new TextDecoder().decode(b);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One length-prefixed TCP connection as a DataChannel-like object. */
export function tcpDataChannel(host, port) {
  return new StreamDataChannel(connect(port, host));
}

export async function makeTopic(kafka, name, numPartitions = 1) {
  const created = await kafka.createTopics(
    new CreateTopicsRequest({
      topics: [new NewTopic({ name, numPartitions, replicationFactor: 1 })],
      timeoutMs: 15000,
    }),
  );
  assert.deepEqual(created.results.map((r) => r.errorCode), [0]);
  // A transaction can add a partition before the leader has seen the new
  // topic. Poll only metadata here, never replay a produce or commit.
  for (let partition = 0; partition < numPartitions; partition++) {
    assert.equal(await waitForPartition(kafka, name, partition), 0n);
  }
}

// Topic creation may succeed before a leader can serve the first fetch.
export async function waitForPartition(client, topic, partition = 0) {
  const request = new ListOffsetsRequest({ topic, partition, timestamp: -1n });
  const deadline = Date.now() + 15000;
  for (;;) {
    const latest = await client.listOffsets(request);
    if (latest.errorCode === 0) return latest.offset;
    assert.ok([3, 5, 6].includes(latest.errorCode), "unexpected ListOffsets error " + latest.errorCode);
    assert.ok(Date.now() < deadline, "partition never ready: " + topic + "/" + partition);
    await sleep(250);
  }
}

// One subscription advances across all response batches. Reopening offset zero
// after each batch would keep rereading the same records.
export async function consume(client, topic, offset, count, options = {}) {
  const records = [];
  const request = new ConsumeRequest({
    topic, partition: 0, offset: BigInt(offset), maxRecords: count, ...options,
  });
  const stream = await client.consume(request, { timeout: 20000 });
  try {
    for await (const chunk of stream) {
      assert.equal(chunk.errorCode, 0, "broker error consuming " + topic);
      records.push(...chunk.records);
      if (records.length >= count) break;
    }
  } finally {
    stream.close?.();
  }
  assert.ok(records.length >= count, "stream ended before all records arrived");
  return records;
}

/** tcpDataChannel for a "host:port" proxy address. */
export function tcpChannelForAddr(addr) {
  const sep = addr.lastIndexOf(":");
  return tcpDataChannel(addr.slice(0, sep), Number(addr.slice(sep + 1)));
}
