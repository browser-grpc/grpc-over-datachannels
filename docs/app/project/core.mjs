// Shared by the in-browser preview, browser app and Node entry points.
import {rpcMethods, jsonCodec, httpClient} from "../assets/connect-web.js";
import {Channel} from "../assets/runtime/js/channel.js";
import {Server} from "../assets/runtime/js/server.js";
import {StatusError} from "../assets/runtime/js/codec.js";
import {memoryDataChannelPair} from "../assets/runtime/js/loopback.js";
import {connectFrameChannel, createConnectMuxChannel, serveGeneratedService} from "../assets/runtime/js/connectmux.js";

export const inputStream = m => ["client_streaming","bidi_streaming"].includes(m.methodKind);
export const outputStream = m => ["server_streaming","bidi_streaming"].includes(m.methodKind);
const calls = {unary:"unary", server_streaming:"serverStream",client_streaming:"clientStream",bidi_streaming:"bidi"};
const kinds = {unary:"unary", server_streaming:"server-streaming",client_streaming:"client-streaming",bidi_streaming:"bidi"};
const id = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x=>x.toString(16).padStart(2,"0")).join("");

export function application(config, bytes) {
  const methods = rpcMethods(bytes);
  for (const [path,m] of methods) {
    if (!Object.hasOwn(config.requests,path) || config.transport==="grpc-web" && inputStream(m)) methods.delete(path);
  }
  if (!methods.size) throw Error("No methods available. Check the selected service and protocol.");
  return {config,methods};
}

export function callOptions(config, {token,metadata={},signal,timeoutMs=config.timeoutMs}={}) {
  const headers = {...metadata};
  if (config.auth!=="none" && token) headers.authorization="Bearer "+token;
  if (config.trace) headers.traceparent="00-"+id(16)+"-"+id(8)+"-01";
  return {headers,signal,timeoutMs};
}

export function dataClient({config,methods},dc) {
  const channel = config.transport.startsWith("connect")
    ? createConnectMuxChannel(connectFrameChannel(dc)) : new Channel(dc);
  const call=async function* (path,requests,opts) {
    const m = methods.get(path);
    if (!m) throw Error("Unknown method: "+path);
    const response = await channel[calls[m.methodKind]](path,inputStream(m)?requests:requests[0],
      jsonCodec(m.input),jsonCodec(m.output),{metadata:opts.headers,timeout:opts.timeoutMs,signal:opts.signal});
    if (outputStream(m)) yield* response;
    else yield response;
  };
  if (config.mesh?.clientAssist) call.share=async(records,opts)=>{
    const {DiscoveryClient}=await import("../examples/mesh/mesh_grpc_dc.js");
    const {Directory}=await import("../examples/mesh/mesh_pb.js");
    const reply=await new DiscoveryClient(channel).sync(new Directory({records}),{
      metadata:opts.headers,timeout:Math.min(opts.timeoutMs,5000),signal:opts.signal});
    if(reply.records.length>16 || reply.records.some(s=>s.length>3072)) throw Error("Invalid directory");
    return reply.records;
  };
  return call;
}

export function webClient({config,methods}, base) {
  const call = httpClient(methods,base,config.transport);
  return (path,requests,opts) => call(path,requests,opts,true);
}

// Every handler accepts an async iterable and yields JSON messages.
// Normalize unary methods at the wire boundary, preserving live streams.
export function dispatcher(app,handlers,{authorize,observe}={}) {
  const {config,methods}=app;
  return async function* dispatch(path,requests,ctx) {
    const start=performance.now();
    let code=0, count=0;
    try {
      if (!methods.has(path)) throw new StatusError(12,"Unknown procedure");
      if (config.auth!=="none" && !await authorize?.(ctx.metadata.authorization,ctx.signal))
        throw new StatusError(16,"Valid access token required");
      const values=handlers[path](requests,{...ctx,path,app});
      for await (const item of values) {
        ctx.signal?.throwIfAborted();
        count++;
        yield item;
      }
    } catch (err) {
      code=err.code || 13;
      throw err;
    } finally {
      const trace=ctx.metadata?.traceparent;
      if (config.monitor || config.trace) observe?.({path,code,count,ms:Math.round(performance.now()-start),
        traceId:config.trace && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(trace) ? trace.slice(3,35) : undefined});
    }
  };
}

export function dataServer(app,dc,dispatch) {
  const definition={name:app.config.name,methods:Object.create(null)};
  for (const [path,m] of app.methods) {
    const run=(input,ctx)=>dispatch(path,inputStream(m)?input:[input],ctx);
    definition.methods[path]={
      path,kind:kinds[m.methodKind],requestType:jsonCodec(m.input),responseType:jsonCodec(m.output),
      handler:outputStream(m)?run:async(input,ctx)=>{
        let value,seen=false;
        for await (const v of run(input,ctx)) {
          if (seen) throw new StatusError(13,"Only one response allowed");
          seen=true;
          value=v;
        }
        if (!seen) throw new StatusError(13,"Missing response");
        return value;
      },
    };
  }
  if(app.discovery) {
    const method=app.discovery.methods.Sync;
    if(definition.methods[method.path]) throw Error("Reserved mesh procedure");
    definition.methods[method.path]=method;
  }
  if (app.config.transport.startsWith("connect")) return serveGeneratedService(connectFrameChannel(dc),definition);
  const server=new Server();
  server.addService(definition);
  server.serve(dc);
  return server;
}

export function localPair(app,dispatch) {
  const [a,b]=memoryDataChannelPair();
  dataServer(app,b,dispatch);
  return {call:dataClient(app,a),close:()=>a.close()};
}
