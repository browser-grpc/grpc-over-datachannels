// The same generated Echo service and client must work unchanged with
// every combination of JS and Rust peers, in Node or a real browser.
import {Channel, Server, StatusError, memoryDataChannelPair, setTracer} from "../js/index.js";
import {EventBusBroker, EventBusClient, subscribeEvents} from "../js/src/eventbus.js";
import {decodeFrame,encodeFrame,encodeTimeout,parseTimeout,parseTraceparent} from "../js/src/codec.js";
import {installRustControl,installRustStructCodec,loadRustBackend} from "../js/src/rust_backend.js";
import {connectFrameChannel, createConnectMuxChannel, serveGeneratedService} from "../js/src/connectmux.js";
import {EchoClient, createEchoService} from "../js/examples/echo_grpc_dc.js";
import {EchoRequest} from "../js/examples/echo_pb.js";
import {handlers} from "../js/examples/echo_interop.js";

function check(ok, text) { if (!ok) throw Error(text); }
async function rejects(promise, code) {
  try { await promise; } catch (e) { check(e.code===code, "expected code "+code+", received "+e.code+" "+e.message); return; }
  throw Error("expected RPC status "+code);
}
const req = (message,count=0) => new EchoRequest({message,count});
const promise = () => {
  let resolve;
  const value = new Promise(r=>{resolve=r;});
  return {value,resolve};
};
const deadline = async (task,label,timeout=6000) => {
  let timer;
  try {
    return await Promise.race([task,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error("timed out at "+label)),timeout);
    })]);
  } finally { clearTimeout(timer); }
};

export async function runPair({binding,clientRust,serverRust,channels,baseURL,struct=false}) {
  const [a,b] = channels ?? memoryDataChannelPair();
  const label = [struct?"dcs1":binding?"connect":"grpc",clientRust?"rust":"js",serverRust?"rust":"js"].join("/");
  const backend = (clientRust || serverRust) && await loadRustBackend(baseURL,binding);
  const started=promise(), stopped=promise();
  const spans=[], monitor=[];
  const service=createEchoService({...handlers,
    async unary(request,ctx) {
      if (request.message==="idle") {
        started.resolve();
        await new Promise(resolve=>ctx.signal?.addEventListener("abort",resolve,{once:true}));
        stopped.resolve();
      }
      ctx.setHeaders({"x-header":"ok"});
      ctx.setTrailers({"x-end":"done"});
      return handlers.unary(request,ctx);
    },
  });
  const serve=new Server();
  serve.setStructCodec(struct);
  const broker = !struct && !binding && new EventBusBroker().register(serve);
  setTracer({onEnd:(...args)=>spans.push(args)});
  try {
    if (binding && !serverRust) serveGeneratedService(connectFrameChannel(b),service);
    else {
      serve.monitorTo(line=>monitor.push(line));
      serve.addService(service);
      serve.serve(b,serverRust?{backend}:{});
    }
    const channel = binding && !clientRust ? createConnectMuxChannel(connectFrameChannel(a))
      : new Channel(a,clientRust?{backend}:{});
    if (struct) channel.setStructCodec(true);
    const client = new EchoClient(channel);
    const options = {timeout:4000};
    let headers, trailers;
    const unary = await client.unary(req("typed"),{...options, metadata:{"x-echo":"works"},
      onHeaders:md=>{headers=md;},onTrailers:md=>{trailers=md;}});
    check(unary.message==="echo: typed [works]","metadata: "+unary.message);
    check(headers?.["x-header"]==="ok" && trailers?.["x-end"]==="done","response metadata "+JSON.stringify({headers,trailers}));
    if (serverRust) check(monitor.length===2 && spans.some(s=>s[0]==="server"),"missing server observations");
    if (clientRust) {
      check(spans.some(s=>s[0]==="client"),"missing client trace");
      const view = new EchoClient(channel.withMetadata(async()=>({"x-echo":"provider"})));
      check((await view.unary(req("check"),options)).message==="echo: check [provider]","metadata provider");
    }
    const ticks=[];
    for await(const item of await client.serverStream(req("s",3),options)) ticks.push(item.index);
    check(ticks.join(",")==="0,1,2","server stream");
    const joined=await client.clientStream([req("one"),req("two")],options);
    check(joined.message==="one+two","client stream");
    const resume=promise();
    async function* inputs() { yield req("first"); await resume.value; yield req("then"); }
    const output=await client.bidi(inputs(),options);
    const replies=[];
    for await(const item of output) { replies.push(item.message); resume.resolve(); }
    check(replies.join()==="first,then","interleaving");
    await rejects(client.unary(req("fail"),options),3);
    await rejects(client.unary(new EchoRequest({message:"slow",delayMs:180}),{timeout:30}),4);
    if (clientRust) {
      async function* failed() { yield req("partial"); throw new StatusError(3,"source stopped"); }
      await rejects(client.clientStream(failed(),options),3);
    }
    if (serverRust) {
      const controller = new AbortController();
      const pending=client.unary(req("idle"),{signal:controller.signal,...options});
      await started.value;
      controller.abort();
      await rejects(pending,1);
      await stopped.value;
    }
    if (broker) {
      const waitForCount = async count => {
        const until = performance.now()+2000;
        while (broker.stats().subscribers !== count) {
          if (performance.now() >= until) throw Error("subscriber count did not reach " + count);
          await new Promise(resolve=>setTimeout(resolve,5));
        }
      };
      const stop = new AbortController();
      const stream = await subscribeEvents(new EventBusClient(channel),[],{signal:stop.signal});
      const read = rejects(stream[Symbol.asyncIterator]().next(),1);
      await waitForCount(1);
      stop.abort();
      await read;
      await waitForCount(0);
      check(broker.stats().published===0,"idle unsubscribe required a flush");
    }
    const concurrent=await Promise.all(Array.from({length:8},(_,i)=>client.unary(req("after"+i),options)));
    check(concurrent.every((v,i)=>v.message==="echo: after"+i),"concurrent call after cancellation");
    if (serverRust) {
      serve.requireRendezvousAuth(async token => {if (token!=="test") throw Error("invalid"); return {sub:"ok"};});
      await rejects(client.unary(req("blocked"),options),16);
      const auth=await client.unary(req("auth"),{...options,metadata:{authorization:"Bearer test"}});
      check(auth.message==="echo: auth","authorization");
    }
    return label;
  } catch (e) {
    throw Error(label+" "+(e.message??String(e)),{cause:e});
  } finally { a.close(); b.close(); setTracer(null); }
}

export async function exerciseBackends(options) {
  const restore=await installRustControl(options.baseURL);
  try {
    check(parseTimeout("1001u")===1.001 && encodeTimeout(100000001)==="100001S","Wasm deadline");
    check(parseTimeout("0x1S")===null && parseTraceparent("ff")===null,"malformed control");
    const packet = encodeFrame(2, 0xffffffff, Uint8Array.of(0,128,255));
    const padded = new Uint8Array(packet.length + 5);
    padded.set(packet, 3);
    const header = padded.subarray(3, 3 + packet.length);
    header[0] = 255;
    const {type,streamId,payload} = decodeFrame(header);
    check(type===255 && streamId===0xffffffff && payload.join()==="0,128,255","Wasm frame header");
    await rejects(Promise.resolve().then(()=>decodeFrame(header.subarray(0,9))),3);
    await rejects(Promise.resolve().then(()=>encodeFrame(0x100000002,1)),3);
    const bytes = EchoRequest.encode(req("x".repeat(65536), -123));
    const offset = new Uint8Array(bytes.length + 2);
    offset.set(bytes, 1);
    const message = EchoRequest.decode(offset.subarray(1, bytes.length + 1));
    check(message.message.length===65536 && message.count===-123,"Wasm protobuf spans");
    let truncated = false;
    try { EchoRequest.decode(bytes.subarray(0, bytes.length-1)); }
    catch (error) { truncated = /truncated/.test(error.message); }
    check(truncated, "Wasm protobuf truncation");
    return await exercisePairs(options);
  } finally {
    restore();
  }
}

async function exercisePairs({baseURL,binding,channels}) {
  const passed=[];
  const sample=req("roundtrip",-100);
  const standalone=EchoRequest.encodeStruct(sample);
  for (const {spec,struct} of [{}, {spec:binding}, {struct:true}]) {
    const restore=struct ? await installRustStructCodec(baseURL) : null;
    try {
      if (struct) {
        const linked=EchoRequest.encodeStruct(sample);
        check(linked.length===standalone.length && linked.every((b,i)=>b===standalone[i]),
          "typed DCS1 bytes differ between Rust and JS");
        check(EchoRequest.decodeStruct(standalone).count===-100,"signed count through Wasm");
      }
      for (const [clientRust,serverRust] of [[true,true],[true,false],[false,true],[false,false]]) {
        let pair;
        try {
          pair=await channels?.();
          const item=await deadline(runPair({binding:spec,clientRust,serverRust,channels:pair?.channels,baseURL,struct}),
            JSON.stringify({connect:!!spec,clientRust,serverRust,struct}));
          passed.push(item);
        } finally { pair?.close(); }
      }
    } finally { restore?.(); }
  }
  return passed;
}
