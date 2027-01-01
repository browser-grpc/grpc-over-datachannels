import assert from "node:assert/strict";
import {getEventListeners} from "node:events";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {Channel, Endpoint, FrameType, StatusCode, StatusError, decodeFrame, encodeFrame} from "../index.js";
import {EchoClient} from "../examples/echo_grpc_dc.js";
import {EchoRequest, EchoResponse} from "../examples/echo_pb.js";
import {headersFrame, parseStatus, statusFrame} from "../src/codec.js";
import {encodeEnvelope, encodeMuxFrame} from "../src/connectmux.js";
import {ACTIVE_STREAMS, BUFFER_BYTES, QUEUED_FRAMES, FrameBudget, FrameQueue} from "../src/flow.js";

const exhausted={code:StatusCode.RESOURCE_EXHAUSTED};

test("gRPC and Connect frame words agree with DataView at unsigned boundaries",()=>{
  for (const id of [0,1,255,256,0x12345678,0x7fffffff,0x80000000,0xffffffff]) {
    for (const n of [0,1,255,256,65537]) {
      const data=new Uint8Array(n).fill(42);
      const frame=encodeFrame(FrameType.DATA,id,data);
      const mux=encodeMuxFrame(id,encodeEnvelope(0,data));
      const view=new DataView(frame.buffer);
      const other=new DataView(mux.buffer);
      assert.equal(view.getUint32(1),id);
      assert.equal(view.getUint32(5),n);
      assert.equal(other.getUint32(0),id);
      assert.equal(other.getUint32(5),n);
      const offset=new Uint8Array(frame.length+7).fill(255);
      offset.set(frame,3);
      const decoded=decodeFrame(new DataView(offset.buffer,3,frame.length));
      assert.equal(decoded.streamId,id);
      assert.deepEqual(decoded.payload,data);
    }
  }
  const bad=encodeFrame(FrameType.DATA,1);
  bad.fill(255,5);
  assert.throws(()=>decodeFrame(bad),/4294967295/);
});
function link() {
  const sent=[];
  const dc=new EventTarget();
  dc.readyState="open";
  dc.send=data=>sent.push(decodeFrame(data));
  const receive=data=>dc.dispatchEvent(new MessageEvent("message",{data}));
  return {dc,sent,receive,ep:new Endpoint(dc)};
}

test("typed and raw calls sharing an endpoint keep status and trailer contracts",async()=>{
  const {ep,receive,sent}=link();
  const client=new EchoClient(new Channel(ep));
  const [id,raw]=ep.openStream();
  const trailers=[];
  const call=client.unary(new EchoRequest(),{onTrailers:md=>trailers.push(md)});
  await tick();
  const typed=sent[0].streamId;
  assert.notEqual(id,typed);
  receive(encodeFrame(FrameType.DATA,typed,EchoResponse.encode(new EchoResponse({message:"hi"}))));
  receive(statusFrame(FrameType.TRAILERS,typed,StatusError.ok(),{who:"typed"}));
  receive(statusFrame(FrameType.TRAILERS,id,StatusError.ok(),{who:"raw"}));
  assert.equal((await call).message,"hi");
  assert.deepEqual(trailers,[{who:"typed"}]);
  const {value}=await raw.next();
  assert.ok(value.status instanceof StatusError);
  assert.equal(value.status.code,StatusCode.OK);
  assert.deepEqual(value.status.trailers,{who:"raw"});
  assert.equal(raw.status,value.status);
  for (const [kind,error] of [[FrameType.RST,StatusError.ok()],[FrameType.TRAILERS,StatusError.internal("oops")]]) {
    sent.length=0;
    const response=client.unary(new EchoRequest());
    await tick();
    receive(statusFrame(kind,sent[0].streamId,error,{why:"test"}));
    await assert.rejects(response,e=>e instanceof StatusError && e.code===error.code
      && e.statusMessage===error.statusMessage && e.trailers.why==="test");
  }
  ep.closeAll();
});

test("queue reservations follow delivery and are returned by a failed reader",async()=>{
  const budget=new FrameBudget();
  const a=new FrameQueue(budget), b=new FrameQueue(budget);
  assert.ok(a.push("a",BUFFER_BYTES));
  assert.equal(b.push("blocked",1),false);
  assert.equal((await a.next()).value,"a");
  assert.ok(b.push("b",BUFFER_BYTES));
  b.fail(Error("reset"));
  assert.ok(a.push("reused",BUFFER_BYTES));
  await assert.rejects(b.next(),/reset/);
  const waiting=new FrameQueue(budget);
  const read=waiting.next();
  assert.ok(waiting.push("immediate",1));
  assert.equal((await read).value,"immediate");
  a.discard();
  assert.ok(waiting.push("last",BUFFER_BYTES));
  waiting.end();
  assert.equal((await waiting.next()).value,"last");
  assert.equal((await waiting.next()).done,true);
});

test("only the stalled stream resets at the receive limit, even before dispatch",async()=>{
  for (const attached of [false,true]) {
    const {ep,sent,receive}=link();
    const calls=[];
    const dispatch=async (_path,_headers,input)=>{
      calls.push(input);
      for await (const item of input) if (item.kind==="half-close") return;
    };
    if (attached) ep.dispatcher=dispatch;
    receive(headersFrame(2,"/test/Slow"));
    const data=encodeFrame(FrameType.DATA,2,new Uint8Array());
    if (attached) receive(data); // goes directly to the waiting reader
    for (let i=0;i<QUEUED_FRAMES;i++) receive(data);
    assert.equal(sent.length,0,"the full quota is usable");
    receive(data);
    await tick();
    assert.equal(sent.length,1);
    assert.equal(sent[0].streamId,2);
    assert.equal(sent[0].type,FrameType.RST);
    assert.equal(parseStatus(sent[0].payload).code,exhausted.code);
    if (attached) assert.ok(calls[0].signal.aborted);
    receive(headersFrame(4,"/test/Fast"));
    receive(encodeFrame(FrameType.HALF_CLOSE,4));
    if (!attached) ep.dispatcher=dispatch;
    await tick();
    assert.equal(calls.length,attached?2:1);
    assert.equal(calls.at(-1).signal.aborted,false,"half-close permits the response");
    assert.equal(sent.at(-1).type,FrameType.TRAILERS);
    assert.equal(parseStatus(sent.at(-1).payload).code,0);
    ep.closeAll();
  }
});

test("pre-dispatch resets pay back header and data reservations",async()=>{
  const {ep,receive,sent}=link();
  const head=headersFrame(2,"/test/Aborted");
  const data=encodeFrame(FrameType.DATA,2,Uint8Array.of(1));
  const stop=statusFrame(FrameType.RST,2,new StatusError(StatusCode.CANCELLED));
  for (let i=0;i<=QUEUED_FRAMES;i++) { receive(head);receive(data);receive(stop); }
  ep.dispatcher=()=>assert.fail("aborted work must never reach dispatch");
  await tick();
  assert.deepEqual(sent,[]);
  ep.closeAll();
});

test("active stream cap recovers on close and transport listeners detach",async()=>{
  const {ep,dc}=link();
  const readers=Array.from({length:ACTIVE_STREAMS},()=>ep.openStream());
  assert.throws(()=>ep.openStream(),exhausted);
  ep.closeStream(readers[0][0]);
  ep.openStream();
  dc.dispatchEvent(new Event("close"));
  await assert.rejects(readers[1][1].next(),{code:StatusCode.UNAVAILABLE});
  assert.throws(()=>ep.openStream(),{code:StatusCode.UNAVAILABLE});
  for (const type of ["message","close","error"]) assert.equal(getEventListeners(dc,type).length,0);
});

test("structural channels restore host handlers across reconnects",()=>{
  let closes=0;
  const onclose=()=>closes++;
  const dc={onclose};
  for (let i=0;i<400;i++) {
    const ep=new Endpoint(dc);
    dc.onclose();
    ep.closeAll();
    assert.equal(dc.onclose,onclose);
    assert.equal(dc.onmessage,undefined);
  }
  assert.equal(closes,400);
});

test("mixed Blob and binary arrivals keep wire order",async()=>{
  const {ep,receive}=link();
  const [id,input]=ep.openStream();
  const bytes=index=>encodeFrame(FrameType.DATA,id,Uint8Array.of(index));
  receive(new Blob([bytes(1)]));
  receive(bytes(2));
  receive(new Blob([bytes(3)]));
  receive(statusFrame(FrameType.TRAILERS,id,StatusError.ok()));
  const values=[];
  for await (const event of input) values.push(event.payload?.[0] ?? event.kind);
  assert.deepEqual(values,[1,2,3,"trailers"]);
  ep.closeAll();
});

test("reentrant and blocked sends retain wire order",async()=>{
  const {ep,dc}=link(), order=[];
  const write=i=>ep.sendFrame(Uint8Array.of(i));
  let reentrant;
  dc.send=bytes=>{
    if (bytes[0]===1) reentrant=write(2);
    order.push(bytes[0]);
  };
  const first=write(1);
  dc.bufferedAmount=2**22;
  const third=write(3);
  await tick();
  assert.deepEqual(order,[1]);
  dc.bufferedAmount=0;
  const last=write(4);
  dc.dispatchEvent(new Event("bufferedamountlow"));
  await Promise.all([first,reentrant,third,last]);
  assert.deepEqual(order,[1,2,3,4]);
  ep.closeAll();
});
