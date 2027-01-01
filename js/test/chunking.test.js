import assert from "node:assert/strict";
import test from "node:test";

import {
  DcChunkReassembler,
  MAX_DC_CHUNK_PAYLOAD,
  chunkedDataChannel,
  memoryDataChannelPair,
  splitDcMessage,
} from "../index.js";

test("small messages pass through byte-identical", () => {
  const msg = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(splitDcMessage(msg), [msg]);
  const r = new DcChunkReassembler();
  assert.deepEqual(r.push(msg), msg);
});

test("split + reassemble round-trips 2 MiB", () => {
  const big = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  const chunks = splitDcMessage(big);
  assert.ok(chunks.length > 2, "split into many chunks");
  assert.ok(chunks.every((c) => c.length <= MAX_DC_CHUNK_PAYLOAD + 2));
  const r = new DcChunkReassembler();
  let whole = null;
  for (const c of chunks) {
    const out = r.push(c);
    if (out !== null) whole = out;
  }
  assert.deepEqual(whole, big);
});

test("chunk header never collides with a grpc-dc frame type", () => {
  // 0xF0 is not a valid frame type (0x01..0x05), so a legacy
  // endpoint ignores chunk messages per the forward-compat
  // rule instead of decoding garbage.
  const chunks = splitDcMessage(new Uint8Array(MAX_DC_CHUNK_PAYLOAD + 1));
  assert.equal(chunks[0][0], 0xf0);
});

test("chunkedDataChannel pair moves 1 MiB each way; raw peer still works", async () => {
  const [a, b] = memoryDataChannelPair();
  const ca = chunkedDataChannel(a);
  const cb = chunkedDataChannel(b);
  const big = new Uint8Array(1024 * 1024).fill(7);
  const gotB = new Promise((res) => cb.addEventListener("message", (e) => res(e.data)));
  ca.send(big);
  assert.deepEqual(new Uint8Array(await gotB), big);

  const gotA = new Promise((res) => ca.addEventListener("message", (e) => res(e.data)));
  const small = new Uint8Array([9, 9, 9]);
  b.send(small); // raw (unchunked wrapper) send still delivers
  assert.deepEqual(new Uint8Array(await gotA), small);
});

test("invalid split sizes fail before sending or installing listeners", () => {
  for (const maxPayload of [0, -1, NaN, Infinity, 0.5, 2 ** 53]) {
    const dc = { addEventListener() { assert.fail("invalid wrapper subscribed"); } };
    assert.throws(() => splitDcMessage(Uint8Array.of(1), maxPayload), RangeError);
    assert.throws(() => chunkedDataChannel(dc, {maxPayload}), RangeError);
  }
});

test("chunking bounds incomplete frames and discards their entire tail", () => {
  const limit = 16 * 1024 * 1024 + 9;
  const reassembler = new DcChunkReassembler();
  const frame = new Uint8Array(limit).fill(23);
  const part = new Uint8Array(MAX_DC_CHUNK_PAYLOAD + 2);
  part[0] = 0xf0;
  for (let n = 0; n < 257; n++) assert.equal(reassembler.push(part), null);
  assert.equal(reassembler.push(Uint8Array.of(0xf0, 1, 23))?.length, undefined);
  assert.equal(reassembler.push(Uint8Array.of(0xf0, 0)), null);
  assert.equal(reassembler.push(Uint8Array.of(0xf0, 1, 4)), null);
  assert.equal(reassembler.push(part), null);
  assert.deepEqual(reassembler.push(Uint8Array.of(42)), Uint8Array.of(42));
  let complete;
  for (const piece of splitDcMessage(frame)) complete = reassembler.push(piece);
  assert.deepEqual(complete, frame);
  assert.throws(() => splitDcMessage(new Uint8Array(limit + 1)), RangeError);
});

test("chunker owns only the bytes retained and preserves offsets", () => {
  const reassembler = new DcChunkReassembler();
  const source = Uint8Array.of(88,0xf0,0,3,4,5,88);
  assert.equal(reassembler.push(source.subarray(1,6)), null);
  source.fill(0);
  assert.deepEqual(reassembler.push(Uint8Array.of(0xf0,1,6)), Uint8Array.of(3,4,5,6));
  assert.deepEqual(splitDcMessage(new DataView(Uint8Array.of(1,2,3).buffer,1,1)), [Uint8Array.of(2)]);
});

test("reject incompatible browser channel policies before installing listeners", () => {
  for (const policy of [
    { ordered: false }, { maxRetransmits: 0 }, { maxPacketLifeTime: 0 },
    { maxRetransmits: 2 }, { maxPacketLifeTime: 100 },
  ]) {
    const dc = { ...policy, addEventListener() { assert.fail("listener installed"); } };
    assert.throws(() => chunkedDataChannel(dc), /reliable ordered/);
  }
  const [a, b] = memoryDataChannelPair();
  Object.assign(a, { ordered: true, maxRetransmits: null, maxPacketLifeTime: null });
  chunkedDataChannel(a).close();
  b.close();
});
