import assert from "node:assert/strict";
import {getEventListeners} from "node:events";
import test from "node:test";
import {setImmediate as tick,setTimeout as delay} from "node:timers/promises";
import {Channel, FrameType, Server, StatusCode, encodeFrame, memoryDataChannelPair, setTracer} from "../index.js";
import {headersFrame, parseStatus, decodeFrame} from "../src/codec.js";
import {EchoClient, createEchoService} from "../examples/echo_grpc_dc.js";
import {EchoRequest, EchoResponse} from "../examples/echo_pb.js";

const deadline={code:StatusCode.DEADLINE_EXCEEDED};
const request=new EchoRequest({message:"test"});
const never=()=>new Promise(()=>{});
async function timely(promise,expected) {
  const controller=new AbortController();
  try {
    await assert.rejects(Promise.race([promise,delay(400,"still pending",{signal:controller.signal})]),expected);
  } finally { controller.abort(); }
}

for (const phase of ["metadata","interceptor","send"]) {
  test("deadline covers "+phase+" before the first write",async()=>{
    const dc=new EventTarget(), sent=[];
    dc.send=frame=>sent.push(frame);
    const {promise,resolve}=Promise.withResolvers();
    let channel=new Channel(dc);
    if (phase==="metadata") channel=channel.withMetadata(()=>promise);
    if (phase==="interceptor") channel.addInterceptor(()=>promise);
    if (phase==="send") dc.bufferedAmount=2**22;
    try {
      await timely(new EchoClient(channel).unary(request,{timeout:30}),deadline);
      assert.equal(getEventListeners(dc,"bufferedamountlow").length,0);
      dc.bufferedAmount=0;
      resolve({});
      await tick();
      assert.equal(sent.length,0);
    } finally { channel.endpoint.closeAll(); }
  });
}

test("cancellation covers a stalled metadata provider and late interceptors",async()=>{
  const [a,b]=memoryDataChannelPair(), controller=new AbortController();
  const {promise,resolve}=Promise.withResolvers();
  let intercepted=false;
  const channel=new Channel(a).withMetadata(()=>promise);
  channel.addInterceptor(()=>{intercepted=true;});
  const call=new EchoClient(channel).unary(request,{signal:controller.signal});
  await tick();
  controller.abort();
  await timely(call,{code:StatusCode.CANCELLED});
  assert.equal(getEventListeners(controller.signal,"abort").length,0);
  resolve({});
  await tick();
  assert.equal(intercepted,false);
  b.close();
});

test("abort after trace creation closes the span even before stream allocation",async t=>{
  t.after(()=>setTracer(null));
  const [a,b]=memoryDataChannelPair(), controller=new AbortController();
  const statuses=[];
  setTracer({onStart(){controller.abort();},onEnd(...args){statuses.push(args[4]);}});
  await assert.rejects(new EchoClient(new Channel(a)).unary(request,{signal:controller.signal}),
    {code:StatusCode.CANCELLED});
  assert.deepEqual(statuses,["CANCELLED"]);
  b.close();
});

for (const how of ["cancel","deadline","disconnect"]) {
  test("a stalled handler observes "+how+" and finishes monitoring exactly once",async t=>{
    const [a,b]=memoryDataChannelPair(), ctrl=new AbortController();
    const server=new Server(), statuses=[], spans=[];
    const ready=Promise.withResolvers();
    t.after(()=>{setTracer(null);a.close();});
    setTracer({onEnd:(kind,_path,_trace,_span,status)=>spans.push([kind,status])});
    server.monitor=()=>status=>statuses.push(status);
    server.addService(createEchoService({serverStream:never,clientStream:never,bidi:never,
      unary(_req,ctx) { ready.resolve(ctx);return never(); },
    })).serve(b);
    const call=new EchoClient(new Channel(a)).unary(request,{
      signal:ctrl.signal,timeout:how==="deadline"?60:2000,
    });
    const ctx=await ready.promise;
    const status={cancel:"CANCELLED",deadline:"DEADLINE_EXCEEDED",disconnect:"UNAVAILABLE"}[how];
    if (how==="cancel") ctrl.abort();
    if (how==="disconnect") a.close();
    await timely(call,{code:StatusCode[status]});
    await tick();
    assert.equal(ctx.signal?.aborted,true);
    assert.deepEqual(statuses,[status]);
    assert.deepEqual(spans.sort(),[["client",status],["server",status]]);
  });
}

test("server enforces a wire deadline even for an inactive caller",async()=>{
  const [a,b]=memoryDataChannelPair();
  const messages=[];
  a.addEventListener("message",e=>messages.push(decodeFrame(e.data)));
  let handled=0;
  const {promise,resolve}=Promise.withResolvers();
  const server=new Server();
  server.addInterceptor(()=>promise);
  server.addService(createEchoService({serverStream:never,clientStream:never,bidi:never,unary(){handled++;return new EchoResponse();}})).serve(b);
  a.send(headersFrame(1,"/echo.Echo/Unary",{"grpc-timeout":"25m"}));
  a.send(encodeFrame(FrameType.DATA,1,EchoRequest.encode(request)));
  a.send(encodeFrame(FrameType.HALF_CLOSE,1));
  await delay(90);
  resolve({});
  await tick();
  a.close();
  assert.equal(handled,0);
  assert.deepEqual(messages.map(m=>m.type),[FrameType.TRAILERS]);
  assert.equal(parseStatus(messages[0].payload).code,deadline.code);
});

test("idle response reader still cancels a stalled request source on deadline",async()=>{
  const [a,b]=memoryDataChannelPair();
  let returned=0;
  const input={ [Symbol.asyncIterator](){return this;},next:never,return(){returned++;} };
  const responses=await new EchoClient(new Channel(a)).bidi(input,{timeout:25});
  await delay(80);
  try {
    assert.equal(returned,1);
    await assert.rejects(responses[Symbol.asyncIterator]().next(),deadline);
  } finally { b.close(); }
});
