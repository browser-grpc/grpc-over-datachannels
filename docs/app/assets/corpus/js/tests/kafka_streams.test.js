// Kafka Streams over gRPC end-to-end (word count): generated
// JS clients -> Rust kafka_proxy -> Apache Kafka / Redpanda.
//
// The client creates a TOKENIZE_WORDS -> GROUP_BY_KEY ->
// COUNT topology, produces sentences to the source topic,
// then reads (word, count) records back from the sink and
// queries the topology store with GetStoreValue.
//
// Env-gated: set KAFKA_E2E_PROXY_ADDR=host:port of a running
// kafka_proxy (see scripts/kafka-e2e.sh / `make test-kafka`).
// Skipped otherwise.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Channel, StatusCode } from "../index.js";
import { consume, dec, enc, makeTopic, sleep, tcpChannelForAddr } from "./kafka_helpers.js";
import { KafkaStreamsClient } from "../src/kafka_streams_grpc_dc.js";
import {
  Aggregator,
  CreateTopologyRequest,
  DeleteTopologyRequest,
  DescribeTopologyRequest,
  FetchWindowRequest,
  GetStoreValueRequest,
  ListTopologiesRequest,
  Operator,
  Step,
  Topology,
} from "../src/kafka_streams_pb.js";
import { KafkaClient } from "../src/kafka_grpc_dc.js";
import {
  ConsumeRequest,
  DeleteTopicsRequest,
  MetadataRequest,
  ProduceRequest,
  Record,
} from "../src/kafka_pb.js";

const PROXY_ADDR = process.env.KAFKA_E2E_PROXY_ADDR ?? "";
function makeClients() {
  const dc = tcpChannelForAddr(PROXY_ADDR);
  const channel = new Channel(dc);
  return { dc, kafka: new KafkaClient(channel), streams: new KafkaStreamsClient(channel) };
}

async function setupStreams(t, { partitions = 1 } = {}) {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-in-${id}`;
  const sink = `streams-out-${id}`;
  const name = `wc-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch {
      /* best effort */
    }
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic, partitions);
  }
  const info = await streams.createTopology(
    new CreateTopologyRequest({
      topology: new Topology({
        name,
        sourceTopic: source,
        sinkTopic: sink,
        operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
      }),
    }),
  );
  assert.equal(info.state, "RUNNING");
  return { kafka, streams, source, sink, name, id, info };
}

async function produceLines(kafka, topic, lines, partition = 0) {
  for (const line of lines) {
    const resp = await kafka.produce(
      new ProduceRequest({
        topic,
        partition,
        records: [new Record({ value: enc(line) })],
      }),
    );
    assert.equal(resp.errorCode, 0);
  }
}

async function waitStore(streams, name, word, count) {
  let got = null;
  for (let i = 0; i < 80; i++) {
    got = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: word }));
    if (got.found && got.value === count) return got;
    const state = await streams.describeTopology(new DescribeTopologyRequest({ name }));
    assert.notEqual(state.state, "FAILED", state.error || "topology " + name + " failed");
    await sleep(250);
  }
  assert.fail(`store never reached ${word}=${count} (last: found=${got?.found} value=${got?.value})`);
}

async function drainSink(kafka, sink, partitions) {
  const finalCounts = {};
  let total = 0;
  for (let p = 0; p < partitions; p++) {
    const request = new ConsumeRequest({ topic: sink, partition: p, offset: 0n, maxRecords: 200 });
    let empty = true;
    try {
      for await (const chunk of await kafka.consume(request, { timeout: 3000 })) {
        assert.equal(chunk.errorCode, 0);
        for (const r of chunk.records) {
          finalCounts[dec(r.key)] = dec(r.value);
          total++;
          empty = false;
        }
        // An empty partition never yields. For non-empty partitions, follow
        // the high watermark even when the broker splits a fetch.
        if (chunk.records.length && chunk.records.at(-1).offset + 1n >= chunk.highWatermark) break;
      }
    } catch (error) {
      if (!empty || error.code !== StatusCode.DEADLINE_EXCEEDED) throw error;
    }
  }
  return { finalCounts, total };
}

test("kafka streams word count over gRPC", { skip: !PROXY_ADDR }, async (t) => {
  const { kafka, streams, source, sink, name, id, info } = await setupStreams(t);
  assert.equal(info.applicationId, `streams-${name}`);

  // An unsupported chain is rejected, not silently ignored.
  await assert.rejects(
    streams.createTopology(
      new CreateTopologyRequest({
        topology: new Topology({
          name: `bad-${id}`,
          sourceTopic: source,
          sinkTopic: sink,
          operators: [Operator.COUNT],
        }),
      }),
    ),
  );

  const lines = ["hello world hello", "world of streams", "hello streams"];
  await produceLines(kafka, source, lines);

  const want = { hello: 3n, world: 2n, streams: 2n, of: 1n };
  for (const [word, count] of Object.entries(want)) {
    await waitStore(streams, name, word, count);
  }
  const missing = await streams.getStoreValue(
    new GetStoreValueRequest({ topology: name, key: "absent" }),
  );
  assert.equal(missing.found, false);

  // The sink carries the running counts; the last record per
  // word is its final count.
  const records = await consume(kafka, sink, 0, 8, { maxRecords: 50 });
  const finalCounts = Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)]));
  assert.deepEqual(finalCounts, { hello: "3", world: "2", streams: "2", of: "1" });
});

test("kafka streams topology lifecycle errors", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, streams } = makeClients();
  t.after(() => dc.close());
  // Unknown topology: NOT_FOUND everywhere.
  await assert.rejects(
    streams.describeTopology(new DescribeTopologyRequest({ name: "nope" })),
    /unknown topology/,
  );
  await assert.rejects(
    streams.getStoreValue(new GetStoreValueRequest({ topology: "nope", key: "x" })),
    /unknown topology/,
  );
  await assert.rejects(
    streams.deleteTopology(new DeleteTopologyRequest({ name: "nope" })),
    /unknown topology/,
  );
  // Empty required fields: INVALID_ARGUMENT.
  await assert.rejects(
    streams.createTopology(
      new CreateTopologyRequest({ topology: new Topology({ operators: [] }) }),
    ),
  );
  // List contains a created topology; duplicate create fails;
  // delete then makes describe fail again.
  const { kafka, streams: s2, name } = await setupStreams(t);
  void kafka;
  const listed = await s2.listTopologies(new ListTopologiesRequest({}));
  assert.ok(listed.topologies.some((x) => x.name === name && x.state === "RUNNING"));
  await assert.rejects(
    s2.createTopology(
      new CreateTopologyRequest({
        topology: new Topology({
          name,
          sourceTopic: "x",
          sinkTopic: "y",
          operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
        }),
      }),
    ),
    /already exists/,
  );
  await s2.deleteTopology(new DeleteTopologyRequest({ name }));
  await assert.rejects(
    s2.describeTopology(new DescribeTopologyRequest({ name })),
    /unknown topology/,
  );
});

test("kafka streams delete/recreate resumes without double counting", { skip: !PROXY_ADDR }, async (t) => {
  const { kafka, streams, source, sink, name } = await setupStreams(t);
  await produceLines(kafka, source, ["one two", "two three"]);
  await waitStore(streams, name, "two", 2n);
  await waitStore(streams, name, "one", 1n);
  const before = (await drainSink(kafka, sink, 1)).finalCounts;
  assert.deepEqual(before, { one: "1", two: "2", three: "1" });

  // Delete + recreate with the same application id (derived
  // from the name): the new task must resume from committed
  // offsets, so the already-counted records are NOT replayed
  // and the store's final values stay exactly the same once
  // only the new line is added.
  await streams.deleteTopology(new DeleteTopologyRequest({ name }));
  await sleep(500);
  const recreated = await streams.createTopology(
    new CreateTopologyRequest({
      topology: new Topology({
        name,
        sourceTopic: source,
        sinkTopic: sink,
        operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
      }),
    }),
  );
  assert.equal(recreated.state, "RUNNING");
  await produceLines(kafka, source, ["three three"]);
  await waitStore(streams, name, "three", 3n);
  const two = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "two" }));
  assert.equal(two.found, true);
  assert.equal(two.value, 2n, "resume double-counted already-committed records");
  const after = (await drainSink(kafka, sink, 1)).finalCounts;
  assert.deepEqual(after, { one: "1", two: "2", three: "3" });
});

test("kafka streams word count over 3x3 partitions", { skip: !PROXY_ADDR }, async (t) => {
  const { kafka, streams, source, sink, name } = await setupStreams(t, { partitions: 3 });
  // Spread input over all source partitions.
  await produceLines(kafka, source, ["red blue red"], 0);
  await produceLines(kafka, source, ["blue green"], 1);
  await produceLines(kafka, source, ["red green blue"], 2);
  await waitStore(streams, name, "red", 3n);
  await waitStore(streams, name, "blue", 3n);
  await waitStore(streams, name, "green", 2n);
  const { finalCounts, total } = await drainSink(kafka, sink, 3);
  assert.deepEqual(finalCounts, { red: "3", blue: "3", green: "2" });
  // Every emitted count increment lands once: 3+2+3 tokens.
  assert.equal(total, 8);
});

test("kafka streams aggregation and stateless chain", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-agg-in-${id}`;
  const sink = `streams-agg-out-${id}`;
  const name = `agg-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name,
      sourceTopic: source,
      sinkTopic: sink,
      steps: [
        new Step({ operator: Operator.FILTER, param: "value_gt:2" }),
        new Step({ operator: Operator.SELECT_KEY, param: "value" }),
        new Step({ operator: Operator.GROUP_BY_KEY }),
        new Step({ operator: Operator.AGGREGATE, aggregator: Aggregator.AGGREGATE_SUM }),
      ],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  // Records carry their numeric payload in the value;
  // SELECT_KEY rekeys by it, FILTER drops <= 2.
  for (const v of ["1", "5", "5", "9", "2"]) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: source, partition: 0,
      records: [new Record({ value: enc(v) })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  // Key "5" sums 5+5=10, key "9" is 9; filtered values
  // never reach the store.
  let got;
  for (let i = 0; i < 80; i++) {
    got = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "5" }));
    if (got.found && got.value === 10n) break;
    await sleep(250);
  }
  assert.equal(got.value, 10n);
  const nine = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "9" }));
  assert.equal(nine.value, 9n);
  const one = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "1" }));
  assert.equal(one.found, false, "filtered record reached the store");
});

// Retention uses the event timestamp. Reserve two full minutes for the
// longest fixture and keep all event times on or before the current clock.
function windowOrigin(nowMs) {
  const minute = 60_000n;
  return (BigInt(nowMs) / minute - 2n) * minute;
}

test("Kafka window fixtures keep all events recent and aligned", () => {
  for (const now of [Date.UTC(2025, 0, 1), Date.UTC(2030, 11, 31, 23, 59, 59, 999)]) {
    const origin = windowOrigin(now);
    assert.equal(origin % 60_000n, 0n);
    assert.ok(origin + 120_000n <= BigInt(now));
    assert.ok(origin + 180_000n > BigInt(now));
  }
});

function countByValue(window) {
  return [
    new Step({ operator: Operator.SELECT_KEY, param: "value" }),
    new Step({ operator: Operator.GROUP_BY_KEY }),
    new Step(window),
    new Step({ operator: Operator.COUNT }),
  ];
}

async function setupWindow(t, label, steps) {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-${label}-in-${id}`;
  const sink = `streams-${label}-out-${id}`;
  const name = `${label}-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
    } finally {
      try {
        await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
      } finally {
        dc.close();
      }
    }
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({ name, sourceTopic: source, sinkTopic: sink, steps }),
  }));
  assert.equal(info.state, "RUNNING", info.error || info.state);

  const origin = windowOrigin(Date.now());
  async function produce(offset, value, key) {
    const record = new Record({ value: enc(value), timestampMs: origin + offset });
    if (key !== undefined) record.key = enc(key);
    const resp = await kafka.produce(new ProduceRequest({ topic: source, partition: 0, records: [record] }));
    assert.equal(resp.errorCode, 0);
  }
  function fetchWindow(key, start, end) {
    return streams.fetchWindow(new FetchWindowRequest({
      topology: name, key, windowStartMs: origin + start, windowEndMs: origin + end,
    }));
  }
  async function expectCount(key, start, end, want) {
    let got;
    for (let i = 0; i < 80; i++) {
      got = await fetchWindow(key, start, end);
      if (got.found && got.value === want) return;
      const state = await streams.describeTopology(new DescribeTopologyRequest({ name }));
      assert.equal(state.state, "RUNNING", state.error || state.state);
      await sleep(250);
    }
    assert.fail(`${label} ${key} [${start},${end}) at ${origin} expected ${want}, got ${got.found ? got.value : "missing"}`);
  }
  return { produce, fetchWindow, expectCount };
}

test("kafka streams tumbling window counts and FetchWindow", { skip: !PROXY_ADDR }, async (t) => {
  const { produce, expectCount, fetchWindow } = await setupWindow(t, "win", countByValue({
    operator: Operator.WINDOW_TUMBLING, windowSizeMs: 60_000n,
  }));
  await produce(1_000n, "apple");
  await produce(2_000n, "apple");
  await produce(3_000n, "banana");
  await produce(61_000n, "apple");
  await expectCount("apple", 0n, 60_000n, 2n);
  await expectCount("apple", 60_000n, 120_000n, 1n);
  await expectCount("banana", 0n, 60_000n, 1n);
  assert.equal((await fetchWindow("apple", 120_000n, 180_000n)).found, false);
});

test("kafka streams group membership splits partitions", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-grp-in-${id}`;
  const sinkA = `streams-grp-a-${id}`;
  const sinkB = `streams-grp-b-${id}`;
  const appId = `streams-app-${id}`;
  const names = [`m1-${id}`, `m2-${id}`];
  t.after(async () => {
    try {
      for (const n of names) await streams.deleteTopology(new DeleteTopologyRequest({ name: n }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sinkA, sinkB] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, sinkA, sinkB]) {
    await makeTopic(kafka, topic, 4);
  }
  const chain = [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT];
  const mk = (name, sinkTopic) => streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({ name, applicationId: appId, sourceTopic: source, sinkTopic, operators: chain }),
  }));
  assert.equal((await mk(names[0], sinkA)).state, "RUNNING");
  assert.equal((await mk(names[1], sinkB)).state, "RUNNING");
  // Both members join the same group: together they must own
  // all 4 partitions, disjointly (poll until the rebalance
  // settles).
  let a = [], b = [];
  for (let i = 0; i < 80; i++) {
    const da = await streams.describeTopology(new DescribeTopologyRequest({ name: names[0] }));
    const db = await streams.describeTopology(new DescribeTopologyRequest({ name: names[1] }));
    a = [...da.assignedPartitions].map(Number).sort();
    b = [...db.assignedPartitions].map(Number).sort();
    if (a.length + b.length === 4 && new Set([...a, ...b]).size === 4) break;
    await sleep(250);
  }
  assert.deepEqual([...a, ...b].sort(), [0, 1, 2, 3], `assignments a=${a} b=${b}`);

  // Produce one sentence per source partition; the union of
  // both sinks must hold the full word counts (each word's
  // records within one partition are counted by its owner).
  for (let p = 0; p < 4; p++) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: source, partition: p,
      records: [new Record({ value: enc("shared shared word") })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  // "shared" appears twice per sentence x4 partitions = 8,
  // split across the two members' stores/sinks.
  let totalShared = 0;
  for (let i = 0; i < 80 && totalShared < 8; i++) {
    totalShared = 0;
    for (const n of names) {
      const v = await streams.getStoreValue(new GetStoreValueRequest({ topology: n, key: "shared" }));
      if (v.found) totalShared += Number(v.value);
    }
    if (totalShared < 8) await sleep(250);
  }
  assert.equal(totalShared, 8);
});

test("kafka streams exactly-once commits sink and offsets atomically", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-eos-in-${id}`;
  const sink = `streams-eos-out-${id}`;
  const name = `eos-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const { ProcessingGuarantee } = await import("../src/kafka_streams_pb.js");
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name,
      sourceTopic: source,
      sinkTopic: sink,
      processingGuarantee: ProcessingGuarantee.EXACTLY_ONCE,
      operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  assert.equal(info.applicationId, `streams-${name}`);
  await produceLines(kafka, source, ["eos eos test", "eos"]);
  await waitStore(streams, name, "eos", 3n);
  // read_committed must see exactly the committed counts:
  // final records eos=3, test=1, and nothing aborted/duplicated.
  const records = await consume(kafka, sink, 0, 4, { maxRecords: 50, readCommitted: true });
  const finalCounts = Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)]));
  assert.deepEqual(finalCounts, { eos: "3", test: "1" });
  // Every emitted increment committed exactly once:
  // eos: 1,2,3 (3 records) + test: 1 (1 record).
  assert.equal(records.length, 4);
});

test("kafka streams stream-table join enriches records", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-join-in-${id}`;
  const table = `streams-join-table-${id}`;
  const sink = `streams-join-out-${id}`;
  const name = `join-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, table, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, table, sink]) {
    await makeTopic(kafka, topic);
  }
  // Table: user id -> profile name.
  for (const [k, v] of [["u1", "Ada"], ["u2", "Grace"]]) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: table, partition: 0,
      records: [new Record({ key: enc(k), value: enc(v) })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name,
      sourceTopic: source,
      tableTopic: table,
      sinkTopic: sink,
      steps: [new Step({ operator: Operator.JOIN_TABLE, param: ":" })],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  // Source records are pre-keyed by user id; value = event.
  for (const [k, v] of [["u1", "clicked"], ["u3", "ghost"], ["u2", "bought"]]) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: source, partition: 0,
      records: [new Record({ key: enc(k), value: enc(v) })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  // Sink must carry enriched values and drop u3 (no table entry).
  const records = await consume(kafka, sink, 0, 2, { maxRecords: 50 });
  const joined = Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)]));
  assert.deepEqual(joined, { u1: "clicked:Ada", u2: "bought:Grace" });
  assert.equal(records.length, 2, "record without a table entry must be dropped");
});

test("kafka streams session window merges by gap", { skip: !PROXY_ADDR }, async (t) => {
  const { produce, expectCount } = await setupWindow(t, "sess", countByValue({
    operator: Operator.WINDOW_SESSION, gapMs: 30_000n,
  }));
  await produce(0n, "click");
  await produce(10_000n, "click");
  await produce(120_000n, "click");
  await expectCount("click", 0n, 10_001n, 2n);
  await expectCount("click", 120_000n, 120_001n, 1n);
});

test("kafka streams cogroup folds extra topics into the store", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-cg-in-${id}`;
  const extra = `streams-cg-extra-${id}`;
  const sink = `streams-cg-out-${id}`;
  const name = `cg-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, extra, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, extra, sink]) {
    await makeTopic(kafka, topic);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name, sourceTopic: source, sinkTopic: sink, cogroupSources: [extra],
      steps: [
        new Step({ operator: Operator.GROUP_BY_KEY }),
        new Step({ operator: Operator.COGROUP }),
        new Step({ operator: Operator.AGGREGATE, aggregator: 2 /* SUM */ }),
      ],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  const put = async (topic, k, v) => {
    const resp = await kafka.produce(new ProduceRequest({
      topic, partition: 0, records: [new Record({ key: enc(k), value: enc(v) })],
    }));
    assert.equal(resp.errorCode, 0);
  };
  await put(source, "a", "5");
  await put(extra, "a", "7");
  await put(extra, "b", "3");
  // Observing the fold for "a" does not mean the worker has applied the
  // following record for "b". Check each result against its own key.
  await waitStore(streams, name, "a", 12n);
  await waitStore(streams, name, "b", 3n);
});

test("kafka streams global table join sees all partitions", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-gt-in-${id}`;
  const table = `streams-gt-table-${id}`;
  const sink = `streams-gt-out-${id}`;
  const name = `gt-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, table, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const [topic, parts] of [[source, 1], [table, 3], [sink, 1]]) {
    await makeTopic(kafka, topic, parts);
  }
  // Table entries spread across all 3 partitions.
  for (let p = 0; p < 3; p++) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: table, partition: p,
      records: [new Record({ key: enc(`k${p}`), value: enc(`T${p}`) })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name, sourceTopic: source, tableTopic: table, sinkTopic: sink,
      steps: [new Step({ operator: Operator.JOIN_GLOBAL_TABLE, param: "=" })],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  for (let p = 0; p < 3; p++) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: source, partition: 0,
      records: [new Record({ key: enc(`k${p}`), value: enc("hit") })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  const records = await consume(kafka, sink, 0, 3, { maxRecords: 50 });
  const joined = Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)]));
  assert.deepEqual(joined, { k0: "hit=T0", k1: "hit=T1", k2: "hit=T2" });
});

test("kafka streams PROCESS routes through a client-hosted processor", { skip: !PROXY_ADDR }, async (t) => {
  const { createServer } = await import("node:net");
  const { Server } = await import("../index.js");
  const { createStreamsProcessorService, ProcessorContextClient } = await import("../src/kafka_streams_processor_grpc_dc.js");
  const { ProcessResult, OutRecord } = await import("../src/kafka_streams_processor_pb.js");
  const { StreamDataChannel } = await import("../src/stdio.js");

  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-proc-in-${id}`;
  const sink = `streams-proc-out-${id}`;
  const name = `proc-${id}`;

  // Processor host: uppercase the value, and count calls
  // per key in the topology store via ProcessorContext.
  const ctxDc = tcpChannelForAddr(PROXY_ADDR);
  const ctx = new ProcessorContextClient(new Channel(ctxDc));
  const { GetStateRequest, PutStateRequest } = await import("../src/kafka_streams_processor_pb.js");
  const procServer = new Server();
  procServer.addService(createStreamsProcessorService({
    async process(req) {
      const prev = await ctx.getState(new GetStateRequest({ topology: req.topology, key: dec(req.key) || "calls" }));
      const n = (prev.found ? prev.value : 0n) + 1n;
      await ctx.putState(new PutStateRequest({ topology: req.topology, key: dec(req.key) || "calls", value: n }));
      return new ProcessResult({
        records: [new OutRecord({ key: req.key, value: enc(dec(req.value).toUpperCase()) })],
      });
    },
  }));
  const procSockets = new Set();
  const listener = createServer((socket) => {
    procSockets.add(socket);
    socket.on("close", () => procSockets.delete(socket));
    procServer.serve(new StreamDataChannel(socket));
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const procPort = listener.address().port;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch { /* best effort */ }
    for (const s of procSockets) s.destroy();
    listener.close();
    ctxDc.close();
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const info = await streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name, sourceTopic: source, sinkTopic: sink,
      steps: [new Step({ operator: Operator.PROCESS, param: `tcp://127.0.0.1:${procPort}` })],
    }),
  }));
  assert.equal(info.state, "RUNNING");
  for (const [k, v] of [["a", "hello"], ["a", "again"], ["b", "world"]]) {
    const resp = await kafka.produce(new ProduceRequest({
      topic: source, partition: 0, records: [new Record({ key: enc(k), value: enc(v) })],
    }));
    assert.equal(resp.errorCode, 0);
  }
  // Exercise a processor reply split across multiple Consume frames.
  const records = await consume(kafka, sink, 0, 3, { maxRecords: 1 });
  const got = Object.fromEntries(records.map(r => [dec(r.value), dec(r.key)]));
  assert.deepEqual(got, { HELLO: "a", AGAIN: "a", WORLD: "b" });
  // ProcessorContext wrote call counts into the topology store.
  const calls = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "a" }));
  assert.equal(calls.value, 2n);
});

// Generated-scenario legs: cases come from
// the streams scenario spec (one table for every
// language; Python interprets the same data). The dedicated
// tests above cover the operators these scenarios don't.
import { KAFKA_STREAMS_SCENARIOS } from "./kafka_streams_scenarios.generated.js";

for (const scenario of KAFKA_STREAMS_SCENARIOS) {
  test(`kafka streams generated scenario: ${scenario.name}`, { skip: !PROXY_ADDR }, async (t) => {
    const { kafka, streams, source, sink, name } = await setupStreams(t);
    void kafka;
    void streams;
    void source;
    void sink;
    void name;
    // setupStreams pre-created the legacy word-count
    // topology; generated scenarios need custom chains, so
    // this leg builds its own.
    const { dc, kafka: k2, streams: s2 } = makeClients();
    const id = randomUUID().slice(0, 12);
    const src = `gen-in-${id}`;
    const out = `gen-out-${id}`;
    const topoName = `gen-${scenario.name}-${id}`;
    t.after(async () => {
      try {
        await s2.deleteTopology(new DeleteTopologyRequest({ name: topoName }));
        await k2.deleteTopics(new DeleteTopicsRequest({ topics: [src, out] }));
      } catch { /* best effort */ }
      dc.close();
    });
    for (const topic of [src, out]) {
      await makeTopic(k2, topic);
    }
    const steps = scenario.chain.map((st) => new Step({
      operator: Operator[st.operator],
      param: st.param,
      aggregator: st.aggregator,
    }));
    const info = await s2.createTopology(new CreateTopologyRequest({
      topology: new Topology({ name: topoName, sourceTopic: src, sinkTopic: out, steps }),
    }));
    assert.equal(info.state, "RUNNING");
    await produceLines(k2, src, scenario.lines);
    for (const [key, value] of Object.entries(scenario.store)) {
      await waitStore(s2, topoName, key, BigInt(value));
    }
    const records = await consume(k2, out, 0, scenario.sinkRecords, { maxRecords: 1 });
    assert.equal(records.length, scenario.sinkRecords);
    assert.deepEqual(Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)])), scenario.sink);
  });
}

test("kafka streams state_dir restores from changelog on recreate", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-sd-in-${id}`;
  const sink = `streams-sd-out-${id}`;
  const name = `sd-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const mk = () => streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name, sourceTopic: source, sinkTopic: sink, stateDir: "state",
      operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
    }),
  }));
  await mk();
  await produceLines(kafka, source, ["persist persist me"]);
  await waitStore(streams, name, "persist", 2n);
  const sinkBefore = (await drainSink(kafka, sink, 1)).total;
  await streams.deleteTopology(new DeleteTopologyRequest({ name }));
  await sleep(600);
  await mk();
  // Store restored from changelog before any new record.
  let restored = null;
  for (let i = 0; i < 40; i++) {
    restored = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "persist" }));
    if (restored.found && restored.value === 2n) break;
    await sleep(250);
  }
  assert.equal(restored?.value, 2n, "store was not restored from changelog");
  await produceLines(kafka, source, ["persist"]);
  await waitStore(streams, name, "persist", 3n);
  const sinkAfter = (await drainSink(kafka, sink, 1)).total;
  assert.equal(sinkAfter, sinkBefore + 1, "restore replayed source records into the sink");
});

test("kafka streams EXACTLY_ONCE + state_dir: changelog commits in the batch transaction", { skip: !PROXY_ADDR }, async (t) => {
  const { dc, kafka, streams } = makeClients();
  const id = randomUUID().slice(0, 12);
  const source = `streams-etx-in-${id}`;
  const sink = `streams-etx-out-${id}`;
  const name = `etx-${id}`;
  t.after(async () => {
    try {
      await streams.deleteTopology(new DeleteTopologyRequest({ name }));
      await kafka.deleteTopics(new DeleteTopicsRequest({ topics: [source, sink] }));
    } catch { /* best effort */ }
    dc.close();
  });
  for (const topic of [source, sink]) {
    await makeTopic(kafka, topic);
  }
  const { ProcessingGuarantee } = await import("../src/kafka_streams_pb.js");
  const mk = () => streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name, sourceTopic: source, sinkTopic: sink, stateDir: "state",
      processingGuarantee: ProcessingGuarantee.EXACTLY_ONCE,
      operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
    }),
  }));
  assert.equal((await mk()).state, "RUNNING");
  await produceLines(kafka, source, ["atomic atomic state"]);
  await waitStore(streams, name, "atomic", 2n);
  // The changelog topic exists and holds the snapshot.
  const meta = await kafka.metadata(new MetadataRequest({ topics: [] }));
  const changelogName = `streams-${name}-store-changelog`;
  assert.ok(meta.topics.some((x) => x.name === changelogName), "changelog topic missing");
  // Delete + recreate: restore comes from the changelog
  // (in-transaction), and read_committed still sees each
  // sink record exactly once.
  await streams.deleteTopology(new DeleteTopologyRequest({ name }));
  await sleep(600);
  await mk();
  let restored = null;
  for (let i = 0; i < 40; i++) {
    restored = await streams.getStoreValue(new GetStoreValueRequest({ topology: name, key: "atomic" }));
    if (restored.found && restored.value === 2n) break;
    await sleep(250);
  }
  assert.equal(restored?.value, 2n);
  const records = await consume(kafka, sink, 0, 3, { maxRecords: 50, readCommitted: true });
  const final = Object.fromEntries(records.map(r => [dec(r.key), dec(r.value)]));
  assert.deepEqual(final, { atomic: "2", state: "1" });
  assert.equal(records.length, 3);
});

test("kafka streams standby promotes with a warm store on delete", { skip: !PROXY_ADDR }, async (t) => {
  const { kafka, streams, source, sink, name } = await setupStreams(t);
  void name;
  // setupStreams' topology shares this test's topics but
  // has its own app id; delete it and build the primary.
  const base = await streams.listTopologies(new ListTopologiesRequest({}));
  for (const info of base.topologies) {
    if (info.sourceTopic === source) {
      await streams.deleteTopology(new DeleteTopologyRequest({ name: info.name }));
    }
  }
  await sleep(600);
  const primary = `sb-${randomUUID().slice(0, 8)}`;
  const mk = streams.createTopology(new CreateTopologyRequest({
    topology: new Topology({
      name: primary, sourceTopic: source, sinkTopic: sink, standbyReplicas: 1,
      operators: [Operator.TOKENIZE_WORDS, Operator.GROUP_BY_KEY, Operator.COUNT],
    }),
  }));
  assert.equal((await mk).state, "RUNNING");
  const standbyName = `${primary}-standby-0`;
  // No client cleanup for the promoted standby here:
  // setupStreams' after hook closes the shared channel
  // first (hook order), and the per-test proxy is discarded
  // by the harness anyway.
  let sb = null;
  for (let i = 0; i < 40; i++) {
    try {
      sb = await streams.describeTopology(new DescribeTopologyRequest({ name: standbyName }));
      break;
    } catch { await sleep(250); }
  }
  assert.equal(sb.role, "STANDBY");
  await produceLines(kafka, source, ["warm warm store"]);
  await waitStore(streams, primary, "warm", 2n);
  // The standby must have caught up before promotion,
  // otherwise it legitimately resumes past these records
  // with a partial store.
  await waitStore(streams, standbyName, "warm", 2n);
  // Delete the primary: the standby promotes and keeps
  // counting from its warm store.
  await streams.deleteTopology(new DeleteTopologyRequest({ name: primary }));
  let role = "";
  for (let i = 0; i < 60; i++) {
    const d = await streams.describeTopology(new DescribeTopologyRequest({ name: standbyName }));
    role = d.role;
    if (role === "ACTIVE" && d.assignedPartitions.length >= 1) break;
    await sleep(250);
  }
  assert.equal(role, "ACTIVE");
  await produceLines(kafka, source, ["warm again"]);
  let got = null;
  for (let i = 0; i < 80; i++) {
    got = await streams.getStoreValue(new GetStoreValueRequest({ topology: standbyName, key: "warm" }));
    if (got.found && got.value === 3n) break;
    await sleep(250);
  }
  assert.equal(got?.value, 3n, "promoted standby lost or double-counted the warm store");
});

test("kafka streams hopping window counts", { skip: !PROXY_ADDR }, async (t) => {
  const { produce, expectCount } = await setupWindow(t, "hop", countByValue({
    operator: Operator.WINDOW_HOPPING, windowSizeMs: 60_000n, windowAdvanceMs: 30_000n,
  }));
  await produce(10_000n, "tick");
  await produce(40_000n, "tick");
  await expectCount("tick", -30_000n, 30_000n, 1n);
  await expectCount("tick", 0n, 60_000n, 2n);
  await expectCount("tick", 30_000n, 90_000n, 1n);
});

test("kafka streams sliding window aggregates by record time", { skip: !PROXY_ADDR }, async (t) => {
  const { produce, expectCount } = await setupWindow(t, "sld", [
    new Step({ operator: Operator.GROUP_BY_KEY }),
    new Step({ operator: Operator.WINDOW_SLIDING, windowSizeMs: 10_000n }),
    new Step({ operator: Operator.AGGREGATE, aggregator: Aggregator.AGGREGATE_COUNT }),
  ]);
  await produce(0n, "x", "evt");
  await produce(5_000n, "x", "evt");
  await produce(30_000n, "x", "evt");
  await expectCount("evt", -9_999n, 1n, 1n);
  await expectCount("evt", -4_999n, 5_001n, 2n);
});
