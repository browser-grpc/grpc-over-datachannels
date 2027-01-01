import assert from "node:assert/strict";
import {getEventListeners} from "node:events";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {fetchRendezvousDescriptor, rendezvousChannel} from "../index.js";
import {openHttpTransport, signalViaHttp} from "../src/signaling.js";
import {readSetupByte} from "../src/setup.js";

test("browser setup consumes one byte before SDP finishes and releases its listeners", async () => {
  for (const outcome of ["probe","ready","malformed","text","close","abort","closed","aborted"]) {
    const dc=new EventTarget(), source=new AbortController();
    dc.readyState=outcome==="closed" ? "closed" : "connecting";
    if (outcome==="aborted") source.abort();
    const byte=readSetupByte(dc,source.signal);
    if (outcome==="abort") source.abort();
    if (outcome==="close") dc.dispatchEvent(new Event("close"));
    const data=outcome==="text" ? "0" : outcome==="malformed" ? new ArrayBuffer(2)
      : Uint8Array.of(outcome==="ready" ? 1 : 0).buffer;
    dc.dispatchEvent(new MessageEvent("message",{data}));
    dc.dispatchEvent(new MessageEvent("message",{data:Uint8Array.of(9).buffer}));
    assert.equal(await byte, outcome==="probe" ? 0 : outcome==="ready" ? 1 : null, outcome);
    for (const name of ["message","close"]) assert.equal(getEventListeners(dc,name).length,0);
    assert.equal(getEventListeners(source.signal,"abort").length,0);
  }
});

test("native setup consumes only the queued byte view and releases listeners synchronously", () => {
  const slab=Buffer.from([9,1,8]);
  return Promise.all([slab.subarray(1,2),slab,Buffer.alloc(0)].map(async data=>{
    class Queued extends EventTarget {
      addEventListener(name,callback,options) {
        super.addEventListener(name,callback,options);
        if (name==="message") this.dispatchEvent(new MessageEvent(name,{data}));
      }
    }
    const dc=new Queued(),source=new AbortController();
    const byte=readSetupByte(dc,source.signal);
    for (const name of ["message","close"]) assert.equal(getEventListeners(dc,name).length,0);
    assert.equal(getEventListeners(source.signal,"abort").length,0);
    assert.equal(await byte,data.length===1?1:null);
  }));
});

// Deliberately ignore cancellation inside the host operation. The caller's
// deadline still has to fire, and resolving the operation later must be inert.
function fixture(stage, overrides={}) {
  const source = new AbortController();
  const log = [];
  const {promise,resolve} = Promise.withResolvers();
  let peer, dc, closed=0, request;
  function phase(name, value) {
    log.push(name);
    return stage === name ? promise : value;
  }
  class Peer extends EventTarget {
    iceGatheringState = stage === "ice" ? "gathering" : "complete";
    constructor() { super(); peer=this; }
    createDataChannel() {
      dc=new EventTarget();
      dc.readyState=stage==="open" ? "connecting" : "open";
      return dc;
    }
    createOffer(options) {
      return phase(options?.iceRestart?"restart":"offer",{type:"offer",sdp:"fixture"});
    }
    setLocalDescription(offer) {
      this.localDescription=offer;
      if (stage==="candidate") candidate("early");
      if (stage==="burst") for (let i=0;i<129;i++) candidate(String(i));
      if (stage==="oversized") candidate("x".repeat(4097));
      if (stage==="close") dc.dispatchEvent(new Event("close"));
      return phase("local");
    }
    setRemoteDescription() { return phase("remote"); }
    close() { closed++; }
  }
  function candidate(value) {
    peer.dispatchEvent(Object.assign(new Event("icecandidate"),{candidate:{candidate:value}}));
  }
  const options={
    RTCPeerConnectionImpl:Peer, signal:source.signal, connectTimeoutMs:35,
    trickle:["candidate","burst","oversized","late","legacy"].includes(stage),
    async fetchImpl(url,init) {
      request=init.signal;
      const reply={type:"answer",sdp:"fixture",session:stage==="legacy" ? null : "session-id"};
      return phase(url.split("/").pop(),{ok:true,json:async()=>phase("body",reply)});
    },
    ...overrides,
  };
  return {open:()=>openHttpTransport("/post",options), source, resolve, log, candidate,
    get request() {return request;},
    cleaned(count=1) {
      assert.equal(closed,count);
      assert.equal(getEventListeners(source.signal,"abort").length,0);
      if (!peer) return;
      for (const event of ["icecandidate","icegatheringstatechange"])
        assert.equal(getEventListeners(peer,event).length,0,event);
      for (const event of ["open","error","close"])
        assert.equal(getEventListeners(dc,event).length,0,event);
    },
  };
}

for (const stage of ["offer","local","ice","post","body","remote","candidate","open"]) {
  test("setup times out during "+stage,{timeout:3000},async () => {
    const f=fixture(stage);
    await assert.rejects(f.open(),{name:"TimeoutError"});
    assert.equal(f.request?.aborted ?? true,true);
    f.cleaned();
    const log=f.log.slice();
    f.resolve({type:"answer",sdp:"late"});
    await tick();
    assert.deepEqual(f.log,log,"no late work");
    f.cleaned();
  });
}

test("external cancellation wins before and during host operations",async () => {
  for (const before of [true,false]) {
    const f=fixture("post",{connectTimeoutMs:3000});
    const expected=Error("caller left");
    if (before) f.source.abort(expected);
    const pending=f.open();
    if (!before) {
      await tick();
      assert.equal(f.request.aborted,false);
      f.source.abort(expected);
      assert.equal(f.request.aborted,true);
    }
    await assert.rejects(pending,error=>error===expected);
    f.cleaned(before?0:1);
  }
});

test("failed setup and overflowing candidate queues release the peer",async()=>{
  for (const stage of ["close","burst","oversized"]) {
    const f=fixture(stage);
    await assert.rejects(f.open(),stage==="close"?/closed/:/candidates/);
    assert.equal(f.request,undefined);
    f.cleaned();
  }
});

test("restart owns a new budget, forbids overlap and can be interrupted by close",async()=>{
  for (const interrupt of ["close","timeout","cancel"]) {
    const f=fixture("restart",{connectTimeoutMs:3000});
    const link=await f.open();
    const cancel=new AbortController();
    f.source.abort();
    const pending=link.restartSignaling({timeoutMs:interrupt==="timeout"?30:3000,signal:cancel.signal});
    await assert.rejects(link.restartSignaling(),/in progress/);
    if (interrupt==="close") link.closeSignaling();
    if (interrupt==="cancel") cancel.abort();
    await assert.rejects(pending,{name:interrupt==="timeout"?"TimeoutError":"AbortError"});
    link.closeSignaling();
    assert.equal(getEventListeners(cancel.signal,"abort").length,0);
    f.cleaned();
  }
});

test("candidates stop after close and legacy session-less servers can connect",async()=>{
  for (const stage of ["late","legacy"]) {
    const f=fixture(stage,{connectTimeoutMs:3000});
    const link=await f.open();
    f.candidate("one");
    await tick();
    if (stage==="legacy") await assert.rejects(link.restartSignaling(),/no session/);
    link.closeSignaling();
    f.candidate("two");
    await tick();
    assert.equal(f.log.filter(e=>e==="candidate").length,stage==="late"?1:0);
    f.cleaned();
  }
});

test("streamed and declared response sizes are bounded, even with no Content-Length",async()=>{
  for (const declared of [true,false]) {
    let cancelled=false;
    const body=new ReadableStream({pull(c){c.enqueue(new Uint8Array(1024*1024+1));},cancel(){cancelled=true;}});
    await assert.rejects(signalViaHttp("/post","fixture",async()=>new Response(body,{
      headers:declared?{"content-length":String(1024*1024+1)}:{},
    })),/response too large/);
    assert.ok(cancelled);
  }
  await assert.rejects(signalViaHttp("/post","π".repeat(530000),async()=>assert.fail()),/request too large/);
});

test("rendezvous descriptor loading and route fallback respect the total deadline",async t=>{
  const never=()=>new Promise(()=>{});
  await assert.rejects(fetchRendezvousDescriptor("/descriptor",{fetchImpl:never,timeoutMs:25}),{name:"TimeoutError"});
  const original=globalThis.RTCPeerConnection;
  t.after(()=>{if (original) globalThis.RTCPeerConnection=original;else delete globalThis.RTCPeerConnection;});
  let closed=0;
  globalThis.RTCPeerConnection=class extends EventTarget {
    createDataChannel(){return new EventTarget();}
    setRemoteDescription(){return never();}
    close(){closed++;}
  };
  const descriptor={host:"203.0.113.10",port:443,iceUfrag:"abcd1234",icePwd:"0123456789abcdefghijkl",fingerprint:"AB:CD"};
  await assert.rejects(rendezvousChannel(descriptor,{mode:"auto",timeoutMs:30,directTimeoutMs:90,
    relay:{...descriptor,iceServers:[{urls:"turn:example.org"}]}}),{routeFailure:"timeout"});
  assert.equal(closed,1,"no new relay after budget expired");
});
