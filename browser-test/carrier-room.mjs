// Two browsers, two single-use invites. A tunnel can carry the invitations
// and WebRTC signaling, but never the RPC traffic or the CI dashboard.
import {createServer} from "node:http";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {readFileSync,appendFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {WebSocketServer} from "ws";
import {build} from "esbuild";
import {launchBrowser} from "./harness.mjs";
import {publicOnly,verifyRoute} from "./cellular-ice.mjs";

const key=()=>randomBytes(24).toString("base64url");
const validMetric=n=>Number.isFinite(n)&&n>=0&&n<1e7;
const html=`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>grpc-dc · Network test</title>
<style>body{margin:12vh auto;padding:24px;max-width:38rem;background:#11253a;color:#edf6f6;font:17px/1.5 system-ui}
small{color:#7ce2c1;letter-spacing:.12em}h1{line-height:1.15}pre{white-space:pre-wrap;font-size:15px}</style>
<small>GRPC-DC / NETWORK TEST</small><h1>Joining…</h1><pre>Keep this page open while both browsers connect.</pre>
<script src="/peer.js"></script></html>`;

function remote(socket) {
  let id=0,pending;
  socket.on("message",raw=>{
    try {
      const reply=JSON.parse(raw);
      if(!pending || reply.id!==id) return socket.terminate();
      const {resolve,reject,method}=pending;
      pending=null;
      if(reply.failed) reject(Error("Peer failed at "+method));
      else resolve(reply.value);
    } catch {socket.terminate();}
  });
  socket.on("close",()=>pending?.reject(Error("Peer left")));
  return {
    tell(message,args) {socket.send(JSON.stringify({message,args}));},
    async call(method,...args) {
      if(pending || socket.readyState!==1) throw Error("Peer unavailable");
      const timer=setTimeout(()=>socket.terminate(),42000);
      try {
        return await new Promise((resolve,reject)=>{
          pending={resolve,reject,method};
          socket.send(JSON.stringify({id:++id,method,args}));
        });
      } finally {clearTimeout(timer);}
    },
  };
}

export function turnServers(path) {
  // Accept short-lived RTCIceServer credentials, never a provider API key.
  const json=JSON.parse(readFileSync(path,"utf8"));
  const servers=json.iceServers??json;
  if(!Array.isArray(servers)) throw Error("Expected an iceServers array");
  const modes=new Map();
  for(const {urls,username,credential} of servers) {
    for(const url of [urls].flat()) {
      if(typeof url!=="string" || !/^turns?:[a-z0-9.-]+:\d{1,5}(\?transport=(udp|tcp))?$/i.test(url)) continue;
      if(typeof username!=="string" || !username || typeof credential!=="string" || !credential)
        throw Error("Missing short-lived TURN login");
      const mode=url.startsWith("turns:")?"tls":url.endsWith("=tcp")?"tcp":"udp";
      if(!modes.has(mode)) modes.set(mode,{urls:url,username,credential});
    }
  }
  if(!modes.size) throw Error("No TURN endpoints supplied");
  return modes;
}

export async function exercise(peers,mode,servers,loopback) {
  const [a,b]=peers;
  const relay=mode!=="direct";
  const policy=relay?"relay":"all";
  const publicPath=!loopback && !relay;
  const offer=await a.call("describe",servers,null,policy);
  const left=publicPath?publicOnly(offer,"First browser"):{sdp:offer};
  const answer=await b.call("describe",servers,left.sdp,policy);
  const right=publicPath?publicOnly(answer,"Second browser",left.ips):{sdp:answer};
  await a.call("accept",right.sdp);
  const challenge=key();
  if(!await a.call("check",challenge) || !await b.call("check") || await a.call("received")!==challenge)
    throw Error("RPC round trip failed");
  const metrics=[];
  for(const [index,peer] of peers.entries()) {
    const path=await peer.call("route");
    if(publicPath) verifyRoute(path,index?left.ips:right.ips);
    if(relay && (path.localType!=="relay" || path.type!=="relay" ||
      path.relayProtocol && path.relayProtocol!==mode)) throw Error("Unverified TURN path");
    const {setupMs,medianMs,maxMs,payloadMbps}=await peer.call("measure");
    if(![setupMs,medianMs,maxMs,payloadMbps].every(validMetric)) throw Error("Invalid metrics");
    metrics.push({setupMs,medianMs,maxMs,payloadMbps});
  }
  return {mode,scope:loopback?"fixture":relay?"relay":"public",directions:2,rpcModes:4,metrics};
}

export async function room({auto=false,loopback=false,modes,origin,report}) {
  const invites=new Map([[key(),0],[key(),1]]);
  const peers=[],sockets=new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false});
  const source=(await build({entryPoints:[fileURLToPath(new URL("./carrier-page.mjs",import.meta.url))],
    bundle:true,write:false,minify:true,format:"iife"})).outputFiles[0].text;
  const server=createServer((req,res)=>{
    res.setHeader("cache-control","no-store");
    res.setHeader("referrer-policy","no-referrer");
    res.setHeader("content-security-policy","default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    if(req.method!=="GET" || !["/","/peer.js"].includes(req.url)) return res.writeHead(404).end();
    res.setHeader("content-type",req.url==="/"?"text/html; charset=utf-8":"text/javascript");
    res.end(req.url==="/"?html:source);
  });
  server.listen(auto?0:Number(process.env.CARRIER_PORT||0),"127.0.0.1");
  await once(server,"listening");
  const local="http://127.0.0.1:"+server.address().port;
  let browser,timer,base=local;
  try {
    if(origin) base=await origin(local);
    const ready=new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(Error("Invitation expired")),auto?30000:600000);
      server.on("upgrade",(req,stream,head)=>{
        if(req.url!=="/pair" || req.headers.origin!==base || sockets.clients.size>=8)
          return stream.destroy();
        sockets.handleUpgrade(req,stream,head,socket=>{
          socket.on("error",()=>socket.terminate());
          const auth=setTimeout(()=>socket.terminate(),5000);
          socket.once("message",raw=>{
            clearTimeout(auth);
            let ticket;
            try {ticket=JSON.parse(raw).ticket;} catch {}
            if(!invites.has(ticket)) return socket.terminate();
            const index=invites.get(ticket);
            invites.delete(ticket);
            peers[index]=remote(socket);
            peers[index].tell("Waiting for the other browser");
            if(!invites.size) resolve();
          });
        });
      });
    });
    const urls=[...invites.keys()].map(k=>base+"/#"+k);
    if(auto) {
      browser=await launchBrowser("chromium");
      await Promise.all(urls.map(async url=>(await browser.newPage()).goto(url)));
    } else {
      console.log("Open one private link per device within ten minutes.");
      urls.forEach(url=>console.log(url));
    }
    await ready;
    clearTimeout(timer);
    const summary=[],failures=[];
    for(const [mode,servers] of modes) {
      peers.forEach(peer=>peer.tell("Testing "+mode.toUpperCase()));
      let row;
      try {row=await exercise(peers,mode,servers,loopback);}
      catch(err) {
        failures.push(mode);
        summary.push(mode.toUpperCase()+" · failed");
        console.error(mode+" failed",err.message);
        continue;
      }
      if(report) appendFileSync(report,JSON.stringify(row)+"\n",{mode:0o600});
      const message=mode.toUpperCase()+" · "+row.scope+" · 4 RPC modes each way · "+
        row.metrics.map(m=>m.medianMs.toFixed(1)+" ms").join(" / ");
      summary.push(message);
      console.log(message);
    }
    peers.forEach(peer=>peer.tell(failures.length?"Some routes failed":"Both directions passed",summary));
    await new Promise(resolve=>setTimeout(resolve,200));
    if(failures.length) throw Error("Routes failed: "+failures.join(", "));
  } finally {
    clearTimeout(timer);
    for(const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    server.closeAllConnections();
    await browser?.close();
  }
}
