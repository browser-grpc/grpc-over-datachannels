import assert from "node:assert/strict";
import test from "node:test";
import {checkLiveStun, gatherServerReflexive} from "./live-stun.mjs";

function mockPeer(t, gather) {
  let closed = 0;
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class {
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() { gather(this); }
    close() { closed++; }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = previous;
  });
  return () => closed;
}

test("a mapped candidate succeeds without waiting for the end of ICE", async t => {
  const closed = mockPeer(t, pc => pc.onicecandidate({candidate:{candidate:"candidate:1 typ srflx raddr x"}}));
  assert.equal((await gatherServerReflexive(100)).outcome, "srflx");
  assert.equal(closed(), 1);
});

test("a stalled gathering attempt closes before a fresh attempt", async t => {
  let tried = 0;
  const closed = mockPeer(t, pc => {
    if (++tried === 2) {
      assert.equal(closed(), 1);
      pc.onicecandidate({candidate:{candidate:"candidate:1 typ srflx raddr x"}});
    }
  });
  const warnings = [];
  await checkLiveStun({evaluate:fn => fn(10)}, "test", msg => warnings.push(msg));
  assert.match(warnings[0], /timeout/);
  assert.equal(closed(), 2);
});

test("two host-only attempts fail without printing addresses", async t => {
  const closed = mockPeer(t, pc => {
    pc.onicecandidateerror({errorCode:701});
    pc.onicecandidate({candidate:{candidate:"candidate:1 private-address typ host generation 0"}});
    pc.onicecandidate({candidate:null});
  });
  await assert.rejects(checkLiveStun({evaluate:fn => fn(100)}, "test", () => {}), error => {
    assert.match(error.message, /attempt 2.*complete.*701/);
    assert.doesNotMatch(error.message, /private-address/);
    return true;
  });
  assert.equal(closed(), 2);
});

test("a session description error fails immediately", async t => {
  const closed = mockPeer(t, () => { throw Error("invalid description"); });
  await assert.rejects(checkLiveStun({evaluate:fn => fn(100)}, "test"), /invalid description/);
  assert.equal(closed(), 1);
});
