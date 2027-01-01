// Local development host. Serve only the browser files, never the project tree.
import {createServer} from "node:http";
import {createServer as h2,createSecureServer} from "node:http2";
import {readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {app,config,events,ice,read,service} from "./node.mjs";
import {backendFiles,dataServer} from "./core.mjs";
import runtimeFiles from "./runtime-files.mjs";

const {transport:t,server}=config;
const native=server==="node";
const rtc=t.endsWith("-dc");
if(config.mesh && native && process.env.GRPC_DC_MESH_ENABLED!=="0") {
  const {launch}=await import("../examples/mesh/main.mjs");
  app.mesh=await launch(config.mesh);
}
const dispatch=native?await service():null;
const allowedOrigin=process.env.RPC_ORIGIN;
const port=Number(process.env.PORT||8090);
const host="127.0.0.1";
const secure=!!process.env.TLS_CERT;
if (secure!==!!process.env.TLS_KEY) throw Error("Set both TLS_CERT and TLS_KEY.");
const attach=dc=>dataServer(app,dc,dispatch);
if(config.direct && native && rtc && (process.env.DIRECT_LOCAL || process.env.DIRECT_AUTO==="1" || process.env.DIRECT_PUBLIC ||
   process.env.DIRECT_IPV6 || process.env.DIRECT_STUN)) {
  const {runListener}=await import("../native/rtc/invite-server.mjs");
  const stop=await runListener(process.env,attach);
  for(const signal of ["SIGINT","SIGTERM"]) process.once(signal,async()=>{
    await stop();
    if(!app.mesh) process.exit(0);
  });
}
if (t.endsWith("stdio")) {
  const {pipeChannel}=await import("./stdio.mjs");
  attach(pipeChannel(process.stdin,process.stdout));
} else if (t.endsWith("local") && native) {
  throw Error("Use node client.mjs to run both endpoints in memory.");
} else {
  await listen();
}

async function listen() {
  const http=native && ["connect","grpc-web","grpc"].includes(t)
    ? await import("../native/http.mjs") : null;
  const route=http?.adapter(app.methods,dispatch,app.dcs1);
  const whitelist=new Set(["/project/index.html","/project/browser.mjs","/project/core.mjs","/project/rtc.mjs",
    "/assets/connect-web.js","/runtime/wire_gen.js",...runtimeFiles.map(name=>"/"+name),"/app.json","/schema.bin"]);
  if(config.direct) {
    whitelist.add("/project/invite-controls.mjs");
    whitelist.add("/project/invite-controls.html");
  }
  if(backendFiles(config).length) {
    whitelist.add("/runtime/js/rust_backend.js");
    for(const file of backendFiles(config)) whitelist.add("/assets/app/"+file);
  }
  if(config.mesh?.clientAssist) {
    whitelist.add("/examples/mesh/mesh_pb.js");
    whitelist.add("/examples/mesh/mesh_grpc_dc.js");
  }
  if (server==="browser") { whitelist.add("/handlers.mjs"); whitelist.add("/project/sample.mjs"); }
  const calls=new Map();
  let pending,origin;
  const send=(res,data,code=200)=>{
    res.writeHead(code,{"content-type":"application/json","cache-control":"no-store"});
    res.end(JSON.stringify(data));
  };
  const publicSockets=new WeakSet();
  function accepts(req){
    const authority=req.headers[":authority"] || req.headers.host;
    const path=req.url.split("?")[0];
    if(publicSockets.has(req.socket)) {
      const verified=app.mesh?.verified.tcp;
      if(!verified || authority!==verified || !(rtc?path==="/grpc-dc/signal":app.methods.has(path))) return false;
      return !req.headers.origin || req.headers.origin==="https://"+verified || req.headers.origin===allowedOrigin;
    }
    const remote=allowedOrigin && req.headers.origin===allowedOrigin &&
      (app.methods.has(path) || path==="/grpc-dc/signal");
    return authority===new URL(origin).host && (!req.headers.origin || req.headers.origin===origin || remote);
  }
  async function handle(req,res) {
    if (!accepts(req)) return send(res,{},403);
    const path=req.url.split("?")[0];
    if (allowedOrigin && req.headers.origin===allowedOrigin) {
      res.setHeader("access-control-allow-origin",allowedOrigin);
      res.setHeader("vary","Origin");
      res.setHeader("access-control-expose-headers","grpc-status, grpc-message, grpc-status-details-bin, dc-struct-schema");
      if (req.method==="OPTIONS") {
        res.setHeader("access-control-allow-methods","POST, GET");
        res.setHeader("access-control-allow-headers",req.headers["access-control-request-headers"] || "content-type");
        res.writeHead(204).end();
        return;
      }
    }
    if (path==="/metrics" && config.monitor && native) return send(res,events);
    if (rtc && req.method==="POST" && (path==="/grpc-dc/signal" || path.startsWith("/signal/"))) {
      if (!req.headers["content-type"]?.startsWith("application/json")) return send(res,{},415);
      let text="";
      req.setEncoding("utf8");
      for await (const data of req) {
        text+=data;
        if (text.length>128*1024) return send(res,{},413);
      }
      const msg=JSON.parse(text);
      if (server==="browser" && path==="/signal/wait") {
        if (pending) return send(res,{},409);
        pending=res;
        const timeout=setTimeout(()=>send(res,{}),15000);
        res.on("close",()=>{ clearTimeout(timeout); if (pending===res) pending=null; });
        return;
      }
      if (typeof msg.sdp!=="string") return send(res,{},400);
      if (server==="browser" && path==="/signal/reply") {
        const caller=calls.get(msg.id);
        if (!caller) return send(res,{},404);
        send(caller.res,{type:"answer",sdp:msg.sdp,ready:caller.ready,
          readyProbe:caller.readyProbe && msg.readyProbe===true});
        calls.delete(msg.id);
        return send(res,{});
      }
      if (path!=="/grpc-dc/signal") return send(res,{},404);
      if (native) {
        const {answer}=await import("./rtc.mjs");
        return answer(msg.sdp,ice(),attach,sdp=>send(res,{type:"answer",sdp,ready:msg.ready===true}),msg.ready===true);
      }
      if (!pending) return send(res,{},503);
      const id=randomUUID();
      const ready=msg.ready===true, readyProbe=ready && msg.readyProbe===true;
      calls.set(id,{res,ready,readyProbe});
      const timeout=setTimeout(()=>send(res,{},504),20000);
      res.on("close",()=>{clearTimeout(timeout);calls.delete(id);});
      send(pending,{id,sdp:msg.sdp,ready,readyProbe});
      pending=null;
      return;
    }
    if (route && app.methods.has(path)) return route(req,res);
    if (path==="/" && config.client!=="browser" && server!=="browser")
      return send(res,{service:config.name,procedures:[...app.methods.keys()]});
    const file=path==="/"?"/project/index.html":path;
    if (req.method!=="GET" || !whitelist.has(file))
      return send(res,{},404);
    const content=read(file.slice(1));
    res.writeHead(200,{"content-type":file.endsWith(".html")?"text/html; charset=utf-8":
      file.endsWith(".wasm")?"application/wasm":file.endsWith(".json")?"application/json":file.endsWith(".bin")?"application/octet-stream":"text/javascript",
      "cache-control":"no-store","x-content-type-options":"nosniff",
      "content-security-policy":(backendFiles(config).length?"script-src 'self' 'wasm-unsafe-eval'; ":"")+"default-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'"});
    res.end(content);
  }
  const serve=(req,res)=>handle(req,res).catch(err=>{
    console.error(err.message);
    if (!res.headersSent) send(res,{},400);
  });
  const listener=secure ? createSecureServer({allowHTTP1:true,cert:readFileSync(process.env.TLS_CERT),
    key:readFileSync(process.env.TLS_KEY)},serve) : t==="grpc"?h2(serve):createServer(serve);
  if (http && t==="connect") http.enableSockets(listener,app.methods,dispatch,accepts,app.dcs1);
  if(app.mesh?.c.rpc) {
    if(!app.mesh.c.advertise || !app.mesh.c.tls || config.auth==="none" || (!rtc && !["connect","grpc-web"].includes(t)))
      throw Error("Mesh RPC sharing needs TLS, advertising, authentication and a Connect, gRPC-Web or WebRTC listener.");
    // Only sockets negotiated as HTTP/1.1 on the TLS mesh port enter here.
    // Keep app files, monitoring, browser-server signaling and local settings private.
    const ingress=createServer(serve);
    ingress.prependListener("connection",socket=>publicSockets.add(socket));
    if(t==="connect") http.enableSockets(ingress,app.methods,dispatch,accepts,app.dcs1);
    app.mesh.net.http=ingress;
    app.mesh.net.rpc=t;
  }
  listener.listen(port,host,()=>{
    origin=(secure?"https":"http")+"://"+host+":"+listener.address().port;
    console.log("Listening "+origin);
  });
}
