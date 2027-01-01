import test from "node:test";
import assert from "node:assert/strict";
import {getEventListeners} from "node:events";
import {setImmediate as tick} from "node:timers/promises";
import {chunkedDataChannel} from "../index.js";
import {adaptConnectDataChannel,connectFrameChannel} from "../src/connectmux.js";
import {QUEUED_FRAMES} from "../src/flow.js";

function host() {
  const dc = new EventTarget();
  dc.readyState = "open";
  dc.close = () => {
    dc.readyState = "closed";
    dc.dispatchEvent(new Event("close"));
  };
  dc.receive = data => dc.dispatchEvent(new MessageEvent("message", {data}));
  return dc;
}

for (const kind of ["chunks","connect","adapter"]) {
  function create() {
    const dc = host(), trace = [];
    if (kind === "connect") {
      const channel = connectFrameChannel(dc);
      channel.onMessage(bytes => trace.push([...bytes]));
      channel.onClose(() => trace.push("closed"));
    } else {
      const channel = kind === "chunks" ? chunkedDataChannel(dc) :
        adaptConnectDataChannel(dc, {decode: bytes => bytes, free: () => trace.push("free")});
      channel.addEventListener("message", e => trace.push([...new Uint8Array(e.data)]));
      channel.addEventListener("close", () => trace.push("closed"));
    }
    return {dc, trace};
  }
  const closed = kind === "adapter" ? ["free","closed"] : ["closed"];

  test(kind + " preserves arrival order during asynchronous Blob reads", async () => {
    const {dc,trace} = create();
    dc.receive(new Blob([Uint8Array.of(1)]));
    const view = Uint8Array.of(2,3,4).subarray(1);
    dc.receive(view);
    view.fill(0);
    dc.receive(new Blob([Uint8Array.of(5)]));
    await tick();
    assert.deepEqual(trace, [[1],[3,4],[5]]);
    dc.close();
  });

  test(kind + " closes once, detaches and drops pending Blob reads", async () => {
    const {dc,trace} = create();
    dc.receive(new Blob([Uint8Array.of(1)]));
    dc.receive(Uint8Array.of(2));
    dc.close();
    dc.close();
    await tick();
    for (const type of ["message","close","error","open","bufferedamountlow"]) {
      assert.equal(getEventListeners(dc,type).length,0,type);
    }
    assert.deepEqual(trace,closed);
  });

  test(kind + " terminates on a failed Blob read", async () => {
    const {dc,trace} = create();
    const blob = new Blob([Uint8Array.of(4)]);
    blob.arrayBuffer = async () => { throw new Error("read failed"); };
    dc.receive(blob);
    dc.receive(Uint8Array.of(5));
    await tick();
    assert.deepEqual(trace,closed);
    assert.equal(getEventListeners(dc,"message").length,0);
  });

  test(kind + " stops retaining messages behind a stalled read at the frame cap", async () => {
    const {dc,trace} = create();
    dc.receive(new Blob([Uint8Array.of(1)]));
    for (let n=1; n<QUEUED_FRAMES; n++) dc.receive(Uint8Array.of(2));
    assert.equal(trace.length, 0);
    dc.receive(Uint8Array.of(3));
    await tick();
    assert.deepEqual(trace,closed);
  });
}

test("chunk wrapper preserves property listeners on a structural channel", () => {
  let closes = 0;
  const previous = () => closes++;
  const host = {onclose:previous, readyState:"open", close() { this.onclose(); }};
  const wrapped = chunkedDataChannel(host);
  wrapped.addEventListener("close", () => closes++);
  wrapped.close();
  assert.equal(closes,2);
  assert.equal(host.onclose,previous);
  assert.equal(host.onmessage,undefined);
  assert.throws(() => wrapped.send(Uint8Array.of(1)), /closed/);
});
