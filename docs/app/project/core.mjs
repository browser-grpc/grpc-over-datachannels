// Shared by the in-browser preview, browser app and Node entry points.
import {rpcMethods, rpcKinds, jsonCodec, httpClient} from "../assets/connect-web.js";
import {Channel} from "../assets/runtime/js/channel.js";
import {Server} from "../assets/runtime/js/server.js";
import {StatusError} from "../assets/runtime/js/codec.js";
import {memoryDataChannelPair} from "../assets/runtime/js/loopback.js";
import {connectFrameChannel, createConnectMuxChannel, serveGeneratedService} from "../assets/runtime/js/connectmux.js";

export const inputStream = m => rpcKinds[m.methodKind].input;
export const outputStream = m => rpcKinds[m.methodKind].output;
const id = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x=>x.toString(16).padStart(2,"0")).join("");

export const hasDataChannel = t => t.endsWith("-dc") || t.endsWith("local") || t.endsWith("stdio");

export function configureCodec(select,info,transport) {
  select.disabled=transport==="grpc-web";
  if (select.disabled) select.value="protobuf";
  info.hidden=!select.disabled && select.value!=="dcs1";
  info.textContent=select.disabled ? "gRPC-Web uses protobuf." :
    "DCS1 loads the shared Rust codec locally. Use matching method schemas at both ends.";
}

export function backendFiles(config) {
  const rust = config.backend === "rust";
  const cores = [];
  if (rust || config.codec === "dcs1") cores.push("bridge");
  if (config.rustControls || (rust && config.transport.startsWith("connect"))) cores.push("connect");
  const files = cores.flatMap(name=>["dc_"+name+"_wasm.js","dc_"+name+"_wasm_bg.wasm"]);
  return rust ? ["rust-bridge.mjs",...files] : files;
}

export function backendAssets(config) {
  const files=backendFiles(config);
  if (!files.length) return [];
  const paths=files.map(name=>["assets/app/"+name,"assets/app/"+name]);
  return [["assets/runtime/js/rust_backend.js","runtime/js/rust_backend.js"],...paths];
}

// Only the selected backend loads code. Use the native browser WebRTC
// implementation in either case. No HTTP listener runs inside a page.
export async function prepareBackend(app) {
  const {config,methods}=app;
  if (config.codec && !["protobuf","dcs1"].includes(config.codec)) throw Error("Unknown payload codec");
  if (config.codec==="dcs1" && config.transport==="grpc-web") throw Error("gRPC-Web requires protobuf.");
  if (config.backend && !["js","rust"].includes(config.backend)) throw Error("Unknown RPC backend");
  if (config.backend==="rust" && !hasDataChannel(config.transport))
    throw Error("Rust/WASM requires a DataChannel, local or stdio transport.");
  if (!backendFiles(config).length) return app;
  const {loadRustBackend,loadDcs1Schema,adaptDcs1DataChannel}=await import("../assets/runtime/js/rust_backend.js");
  const base = new URL("../assets/app/",import.meta.url);
  if (config.codec==="dcs1") {
    app.dcs1 = await loadDcs1Schema(base,app.bytes);
    app.wrap = dc => adaptDcs1DataChannel(dc,app.dcs1);
  }
  if (config.backend!=="rust") return app;
  let binding;
  if(config.transport.startsWith("connect")) {
    binding={version:1,transport:"connect",methods:[...methods].map(([path,m])=>({path,kind:rpcKinds[m.methodKind].kind}))};
    if(config.mesh?.clientAssist) {
      const {createDiscoveryService}=await import("../examples/mesh/mesh_grpc_dc.js");
      const {path,kind}=createDiscoveryService({}).methods.Sync;
      binding.methods.push({path,kind});
    }
  }
  app.backend=await loadRustBackend(base,binding,app.dcs1);
  return app;
}

export function application(config, bytes) {
  const methods = rpcMethods(bytes);
  for (const [path,m] of methods) {
    if (!Object.hasOwn(config.requests,path) || config.transport==="grpc-web" && inputStream(m)) methods.delete(path);
  }
  if (!methods.size) throw Error("No methods available. Check the selected service and protocol.");
  return {config,methods,bytes};
}

export function callOptions(config, {token,metadata={},signal,timeoutMs=config.timeoutMs}={}) {
  const headers = {...metadata};
  if (config.auth!=="none" && token) headers.authorization="Bearer "+token;
  if (config.trace) headers.traceparent="00-"+id(16)+"-"+id(8)+"-01";
  return {headers,signal,timeoutMs};
}

function schemaFor(app) {
  if (app.config.codec!=="dcs1") return;
  if (!app.dcs1) throw Error("Initialize the DCS1 codec first.");
  return app.dcs1;
}

export function dataClient(app,dc) {
  const {config,methods,backend}=app;
  const dcs1=schemaFor(app);
  if (config.backend==="rust" && !backend) throw Error("Initialize the Rust backend first.");
  const channel = backend ? new Channel(dc,{backend}) : config.transport.startsWith("connect")
    ? createConnectMuxChannel(connectFrameChannel(dc),{dcs1}) : new Channel(dcs1 ? app.wrap(dc) : dc);
  const call=async function* (path,requests,opts) {
    const m = methods.get(path);
    if (!m) throw Error("Unknown method: "+path);
    const response = await channel[rpcKinds[m.methodKind].method](path,inputStream(m)?requests:requests[0],
      jsonCodec(m.input),jsonCodec(m.output),{metadata:opts.headers,timeout:opts.timeoutMs,signal:opts.signal,
        onHeaders:opts.onHeader,onTrailers:opts.onTrailer});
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

export function webClient(app, base) {
  const call = httpClient(app.methods,base,app.config.transport,schemaFor(app));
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
      path,kind:rpcKinds[m.methodKind].kind,requestType:jsonCodec(m.input),responseType:jsonCodec(m.output),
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
  return serveDefinition(app,dc,definition);
}

export function serveDefinition(app,dc,definition) {
  if (app.config.backend==="rust" && !app.backend) throw Error("Initialize the Rust backend first.");
  const dcs1=schemaFor(app);
  if (!app.backend && app.config.transport.startsWith("connect")) return serveGeneratedService(connectFrameChannel(dc),definition,{dcs1});
  if (dcs1 && !app.backend) dc=app.wrap(dc);
  const server=new Server();
  server.addService(definition);
  server.serve(dc,{backend:app.backend});
  return server;
}

export function localPair(app,dispatch) {
  const [a,b]=memoryDataChannelPair();
  dataServer(app,b,dispatch);
  return {call:dataClient(app,a),close:()=>a.close()};
}
