import assert from "node:assert/strict";
import test from "node:test";
import {getEventListeners} from "node:events";
import {setImmediate as tick} from "node:timers/promises";
import {
  ConnectMuxServer,MuxClient,MuxFlag,adaptConnectDataChannel,connectFrameChannel,
  createConnectMuxChannel,encodeEnvelope,encodeMuxFrame,endStreamFromJson,endStreamToJson,
  gzipCompress,gzipDecompress,
} from "../src/connectmux.js";
import {MESSAGE_BYTES,QUEUED_FRAMES} from "../src/flow.js";

function frames() {
  const sent=[];
  let receive,close;
  return {
    channel:{send:data=>sent.push(data),onMessage:fn=>receive=fn,onClose:fn=>close=fn},
    deliver(id,flag,payload=new Uint8Array()) { receive(encodeMuxFrame(id,encodeEnvelope(flag,payload))); },
    close:()=>close(), sent,
  };
}
const method="/test.Service/Call";
const headers=new TextEncoder().encode(JSON.stringify({":path":method,"connect-kind":["streaming"]}));
const end=endStreamToJson({});

test("mux overload wakes a slow reader and keeps concurrent calls usable",async()=>{
  const {channel,deliver,sent,close}=frames(), client=new MuxClient(channel);
  const first=client.open(method,"streaming",[]), second=client.open(method,"unary",[]);
  for (let i=0;i<QUEUED_FRAMES;i++) deliver(first,0);
  assert.equal(client.active(first),true);
  deliver(first,0);
  assert.equal(client.active(first),false);
  const error=await client.events(first).next();
  assert.equal(error.value.kind,"error");
  assert.equal(error.value.error.code,8);
  assert.equal(sent.filter(f=>f[4]===MuxFlag.Reset).length,1);
  deliver(second,0,Uint8Array.of(42));
  deliver(second,MuxFlag.EndStream,end);
  const events=client.events(second);
  assert.equal((await events.next()).value.payload[0],42);
  assert.equal((await events.next()).value.kind,"end");
  assert.equal((await events.next()).done,true);
  close();
  assert.throws(()=>client.open(method,"unary",[]),{code:14});
});

test("server overload ends just that request and releases its queue",async()=>{
  const {channel,deliver,sent,close}=frames();
  let signal;
  new ConnectMuxServer(channel,async function* (call){
    if (call.streamId===1) {
      signal=call.signal;
      await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
    } else yield* call.input;
  });
  deliver(1,MuxFlag.Headers,headers);
  await tick();
  for (let i=0;i<=QUEUED_FRAMES;i++) deliver(1,0);
  assert.ok(signal.aborted);
  assert.equal(endStreamFromJson(sent[0].subarray(9)).error.code,"resource_exhausted");
  deliver(3,MuxFlag.Headers,headers);
  deliver(3,0,Uint8Array.of(99));
  deliver(3,MuxFlag.EndStream,end);
  await tick();
  assert.deepEqual(sent.map(f=>f[4]),[MuxFlag.EndStream,MuxFlag.Headers,0,MuxFlag.EndStream]);
  assert.equal(sent[2][9],99);
  close();
});

test("headers arrive before a silent stream and return stops both pumps", {timeout:2000}, async()=>{
  for (const read of [false,true]) {
    const {channel,deliver,sent}=frames();
    let returned=0;
    const source={
      [Symbol.asyncIterator]() { return this; },
      next() { return new Promise(()=>{}); },
      return() { returned++;return {done:true}; },
    };
    const call=createConnectMuxChannel(channel).bidi(method,source,{},{});
    deliver(1,MuxFlag.Headers,new TextEncoder().encode('{"hello":["world"]}'));
    const responses=await call;
    const pending=read ? responses.next() : null;
    await tick();
    await responses.return();
    if (pending) assert.ok((await pending).done);
    await tick();
    assert.equal(returned,1);
    assert.deepEqual(sent.map(f=>f[4]),[MuxFlag.Headers,MuxFlag.Reset]);
  }
});

test("mux adapters remove listeners and release the decoder exactly once",()=>{
  for (const wasm of [false,true]) {
    const dc=new EventTarget();
    dc.readyState="open";
    dc.close=()=>dc.dispatchEvent(new Event("close"));
    let releases=0;
    if (wasm) adaptConnectDataChannel(dc,{free(){releases++;}});
    else connectFrameChannel(dc).onClose(()=>releases++);
    dc.close();
    dc.close();
    assert.equal(releases,1);
    for (const type of ["message","bufferedamountlow","open","close","error"])
      assert.equal(getEventListeners(dc,type).length,0,type);
  }
});

test("mux bounds encoded and decoded message sizes",async()=>{
  const payload=new Uint8Array(MESSAGE_BYTES+1);
  assert.throws(()=>encodeEnvelope(0,payload),{code:8});
  const result=await gzipDecompress(await gzipCompress(payload.subarray(1)));
  assert.equal(result.length,MESSAGE_BYTES);
  await assert.rejects(gzipDecompress(await gzipCompress(payload)),{code:8});
});
