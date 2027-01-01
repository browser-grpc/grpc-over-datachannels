import {randomBytes} from "node:crypto";
import {issueRendezvousToken,verifyRendezvousToken} from "../js/src/rendezvous.js";
import {connectFrameChannel,serveGeneratedService,MuxConnectError} from "../js/src/connectmux.js";
import {createEchoService} from "../js/examples/echo_grpc_dc.js";
import {handlers} from "../js/examples/echo_interop.js";
import {getTracer,setTracer} from "../js/src/codec.js";
import {handleConnectTrace} from "../js/src/tracing.js";
import {readFileSync} from "node:fs";
import {loadDcs1Schema} from "../js/src/rust_backend.js";
import {checkedDcs1Mux} from "../js/test/dcs1-mux-wire.mjs";

export async function connectFixture(withDcs1=false) {
  const key=randomBytes(32);
  const token=await issueRendezvousToken(key,{sub:"simulator",aud:"echo",exp:Math.floor(Date.now()/1000)+180});
  const wire=[];
  const schema=withDcs1 && await loadDcs1Schema(new URL("./dc_bridge_gen/",import.meta.url),
    readFileSync(new URL("../fixtures/echo_descriptor_set.bin",import.meta.url)));
  const previous=getTracer();
  let denied=0,spans=0;
  const traces=new Map();
  setTracer({onEnd(kind,path,id,span,status) {
    if(kind==="server" && status==="OK" && traces.has(id)) spans++;
  }});
  const service=createEchoService(handlers);
  for(const method of Object.values(service.methods)) {
    const original=method.handler;
    const run=async(input,ctx,emit)=>{
      const auth=ctx.metadata.authorization;
      if(!auth) {denied++;throw new MuxConnectError("Bearer required",16);}
      if(!auth.startsWith("Bearer ")) throw new MuxConnectError("Bearer required",16);
      await verifyRendezvousToken(key,auth.slice(7),{audience:"echo"});
      return handleConnectTrace(method.path,ctx.metadata,async span=>{
        if(!span?.parentSpanId) throw Error("Missing parent");
        if(!traces.has(span.traceId)) traces.set(span.traceId,new Set());
        traces.get(span.traceId).add(method.path);
        ctx.setHeaders({"x-test-trace":span.traceId});
        const response=await original(input,ctx);
        if(!emit) return response;
        for await(const item of response) emit(item);
      });
    };
    // The fixture has a fixed, small Echo payload. Consume the generator
    // inside the server span so end-of-stream failures are observed.
    method.handler=["unary","client-streaming"].includes(method.kind)?run:async function*(input,ctx) {
      const items=[];
      await run(input,ctx,item=>items.push(item));
      yield* items;
    };
  }
  return {
    token,
    serve(dc) {
      const frames=connectFrameChannel(dc);
      if(!schema) return serveGeneratedService(frames,service);
      const counts={headers:0,requests:0,responses:0};
      wire.push(counts);
      return serveGeneratedService(checkedDcs1Mux(frames,schema,{server:true,counts}),service,{dcs1:schema});
    },
    report:()=>({denied,spans,tracedModes:[...traces.values()].map(set=>set.size),
      ...(schema?{dcs1:wire}:{})}),
    close() {
      if(schema) schema.free();
      setTracer(previous);
    }
  };
}
