// The Playwright matrices use compiled workers. These host-only tests
// control mailbox reads and terminations to exercise the failure paths.
import test from "node:test";
import assert from "node:assert/strict";
import {getEventListeners} from "node:events";
import {setImmediate as tick} from "node:timers/promises";
import {runWorker, workerMailbox} from "./worker-mailbox.mjs";

const native = {wasmUrl:"echo.wasm"};
async function host(t, options = {}) {
  const sent = [];
  let worker;
  const globals = {
    crossOriginIsolated: true,
    window: {},
    postMessage: data => worker.onmessage?.({data}),
    Worker: class {
      stopped = 0;
      constructor() { worker = this; }
      postMessage({sab,buffer}) { this.mailbox = workerMailbox(sab ?? buffer); }
      terminate() { this.stopped++; }
    },
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis,name,previous);
      else delete globalThis[name];
    });
  }
  const dc = new EventTarget();
  dc.readyState = options.state ?? "open";
  dc.close = () => { dc.readyState = "closed"; dc.dispatchEvent(new Event("close")); };
  dc.send = bytes => sent.push(bytes);
  dc.receive = data => dc.dispatchEvent(new MessageEvent("message",{data}));
  const done = runWorker(dc,"echo",options.role ?? "client",options.native);
  await tick();
  return {dc,worker,done,sent};
}

function detached(dc,worker) {
  for (const name of ["message","close","error","open","bufferedamountlow"])
    assert.equal(getEventListeners(dc,name).length,0,name);
  if (worker) {
    assert.equal(worker.stopped,1);
    assert.equal(worker.mailbox.receive(0),false);
  }
}

for (const runtime of [undefined,native]) {
  const label = runtime ? "native" : "hosted";
  test(label + " workers preserve frame order and stop on completion",async t => {
    const {dc,worker,done} = await host(t,{native:runtime});
    for (let i=0; i<5; i++) dc.receive(Uint8Array.of(i));
    for (let i=0; i<5; i++) assert.deepEqual(worker.mailbox.receive(0),Uint8Array.of(i));
    assert.equal(worker.mailbox.receive(0),null);
    if (runtime) postMessage({t:"result",json:'{"lines":["ok"]}'});
    else postMessage({type:"done",lines:["ok"]});
    assert.deepEqual(await done,{lines:["ok"]});
    detached(dc,worker);
  });

  test(label + " workers reject oversized input without handing off a prefix",async t => {
    const {dc,worker,done} = await host(t,{native:runtime});
    dc.receive(new Uint8Array(256 * 1024 + 1));
    await assert.rejects(done,/mailbox full/);
    assert.equal(dc.readyState,"closed");
    detached(dc,worker);
  });

  test(label + " workers bound a stalled queue and cancel the drain timer",async t => {
    const {dc,worker,done} = await host(t,{native:runtime});
    for (let i=0; i<65; i++) dc.receive(Uint8Array.of(i));
    assert.equal(worker.stopped,0);
    dc.receive(Uint8Array.of(65));
    await assert.rejects(done,/mailbox full/);
    detached(dc,worker);
  });
}

test("worker dial detaches on close before open",async t => {
  const {dc,worker,done} = await host(t,{state:"connecting"});
  dc.close();
  await assert.rejects(done,/closed before open/);
  assert.equal(worker,undefined);
  detached(dc);
});

test("a serving worker survives readiness and releases all hooks on disconnect",async t => {
  const {dc,worker,done,sent} = await host(t,{role:"server",native});
  postMessage({t:"ready"});
  await done;
  postMessage({t:"send",bytes:new Uint8Array(1024*1024)});
  assert.equal(sent.length,16);
  for (const chunk of sent) dc.receive(chunk);
  assert.equal(worker.mailbox.receive(0).length,1024*1024);
  assert.equal(worker.stopped,0);
  dc.close();
  dc.close();
  detached(dc,worker);
});

test("invalid worker output terminates the worker and rejects the caller",async t => {
  const {dc,worker,done} = await host(t,{native});
  postMessage({t:"result",json:"{"});
  await assert.rejects(done,SyntaxError);
  detached(dc,worker);
});
