// Run after make wasm-bridge-gen. Use the actual compiled endpoint and
// verify host listener ownership independently of garbage collection.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {setImmediate as tick} from "node:timers/promises";
import init,{BridgeCore,BridgeServer} from "../../../browser-test/dc_bridge_gen/dc_bridge_wasm.js";
import {createRustGrpcDcBridge,createRustGrpcDcServerBridge} from "../js/rust-bridge.mjs";
import {memoryDataChannelPair} from "../../../js/src/loopback.js";
// Mirror the Node timer API: a handle may be an object rather than a number.
const pendingTimers=new Set();
const schedule=globalThis.setTimeout, clear=globalThis.clearTimeout;
globalThis.setTimeout=(fn,ms,...args)=>{
  const handle=schedule((...values)=>{pendingTimers.delete(handle);fn(...values);},ms,...args);
  if (ms>1000) pendingTimers.add(handle);
  return handle;
};
globalThis.clearTimeout=handle=>{pendingTimers.delete(handle);clear(handle);};
const wasm = await init({module_or_path: readFileSync(new URL("../../../browser-test/dc_bridge_gen/dc_bridge_wasm_bg.wasm", import.meta.url))});

function endpoints() {
  const [a,b] = memoryDataChannelPair();
  const listeners = new Set();
  for (const dc of [a,b]) {
    const add = dc.addEventListener.bind(dc), remove = dc.removeEventListener.bind(dc);
    dc.addEventListener = (type,fn) => { listeners.add(fn); add(type,fn); };
    dc.removeEventListener = (type,fn) => { listeners.delete(fn); remove(type,fn); };
  }
  return {client:createRustGrpcDcBridge(a,BridgeCore),
    server:createRustGrpcDcServerBridge(b,BridgeServer),listeners,a,b};
}
const message = new Uint8Array([1,2,3]);
for (const timeout of [false,true]) {
  const {client,server,listeners} = endpoints();
  let cancelled = false;
  const entered = Promise.withResolvers();
  server.registerUnary("/demo/Sleep",async (bytes,_,ctx) => {
    entered.resolve();
    await new Promise(resolve=>ctx.signal.addEventListener("abort",resolve,{once:true}));
    cancelled=true;
    return bytes;
  });
  server.start();
  const result = client.unary("/demo/Sleep",message,{timeout:timeout?100:5000});
  await entered.promise;
  if (!timeout) server.close();
  await assert.rejects(result,err=>err.code===(timeout?4:14));
  await tick();
  assert.equal(cancelled,true);
  client.close();
  assert.equal(listeners.size,0);
  await assert.rejects(client.unary("/demo/Sleep",message),err=>err.code===14);
}
{
  const {client,server,listeners,b} = endpoints();
  server.start();
  const pending=client.unary("/demo/Missing",message);
  // One synchronous burst before the wasm event loop can process a frame.
  for (let i=0;i<4097;i++) b.send(message);
  await assert.rejects(pending,err=>err.code===8);
  await tick();
  assert.equal(listeners.size,0);
}
{
  const {client,server} = endpoints();
  server.registerUnary("/demo/Timed",async payload=>payload);
  server.start();
  for (let i=0;i<10;i++) {
    assert.deepEqual(await client.unary("/demo/Timed",message,{timeout:60000}),message);
  }
  await tick();
  client.close();
  assert.equal(pendingTimers.size,0,"settled calls left deadline timers alive");
}
globalThis.setTimeout=schedule;
globalThis.clearTimeout=clear;
let warm;
for (let i=0;i<400;i++) {
  const {client,server,listeners} = endpoints();
  server.registerBidiInc("/demo/Chat",async (reqs,_,send)=>{
    for (let r;(r=await reqs.next())!==null;) send(r);
  });
  server.start();
  const replies=[];
  await client.bidi("/demo/Chat",[message,message],bytes=>replies.push(bytes));
  assert.deepEqual(replies,[message,message]);
  client.close();
  await tick();
  assert.equal(listeners.size,0);
  if (i===99) warm=wasm.memory.buffer.byteLength;
}
const growth=wasm.memory.buffer.byteLength-warm;
assert.ok(growth<=1024*1024, "excessive wasm memory growth after warmup: "+growth);
console.log("Bridge shutdown, overflow, cancellation and 400 reconnects OK. WASM heap growth after warmup",growth);
