// Two Chromium instances in different Linux network namespaces. Playwright
// passes SDP via local pipes. Only the media path crosses the shaped link.
import {chromium} from "playwright";
import {build} from "esbuild";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";

const work=process.argv[2];
const password=readFileSync(work+"/password","utf8").trim();
const bundle=await build({stdin:{contents:`
  import {Server} from "./js/src/server.js";
  import {Channel} from "./js/src/channel.js";
  import {EchoRequest,EchoResponse} from "./js/examples/echo_pb.js";
  import {EchoClient, createEchoService} from "./js/examples/echo_grpc_dc.js";
  Object.assign(window,{Server,Channel,EchoRequest,EchoResponse,EchoClient,createEchoService});
`,resolveDir:process.cwd()},bundle:true,write:false});
const browsers=[];
async function page(ns) {
  const browser=await chromium.launch({executablePath:work+"/"+ns,args:[
    "--no-sandbox","--disable-dev-shm-usage","--disable-features=WebRtcHideLocalIpsWithMdns"]});
  browsers.push(browser);
  const p=await browser.newPage();
  p.on("pageerror",e=>console.error(ns,e.message));
  await p.route("http://localhost/**", r=>r.fulfill({contentType:"text/html",body:"<!doctype html>"}));
  await p.goto("http://localhost/");
  await p.addScriptTag({content:bundle.outputFiles[0].text});
  return p;
}
const links=[["reader","right"],["wan","left"]];
function shape(delay,loss) {
  for (const [ns,port] of links) {
    execFileSync("ip",["netns","exec",ns,"tc","qdisc","replace","dev",port,"root","netem",
      "delay",delay+"ms","loss","random",loss+"%"]);
  }
}
function counters() {
  return links.map(([ns,port])=>{
    const [q]=JSON.parse(execFileSync("ip",["netns","exec",ns,"tc","-j","-s","qdisc","show","dev",port]));
    assert.equal(q.kind,"netem");
    return {packets:q.packets,drops:q.drops};
  });
}
async function peer(p,transport,sdp) {
  return p.evaluate(async ({transport,password,sdp})=>{
    window.pc?.close();
    const relay=transport!=="direct";
    const pc=window.pc=new RTCPeerConnection(relay?{iceTransportPolicy:"relay",
      iceServers:[{urls:"turn:11.20.0.1:3478?transport="+transport,username:"test",credential:password}]}:{iceServers:[]});
    window.ready=false;
    if (sdp) {
      pc.ondatachannel=({channel})=>{
        channel.binaryType="arraybuffer";
        const server=new Server();
        const service=createEchoService({unary:r=>new EchoResponse({message:"echo: "+r.message})});
        server.addService({...service,methods:{Unary:service.methods.Unary}});
        server.serve(channel);
        window.ready=true;
      };
      await pc.setRemoteDescription(sdp);
    } else {
      const dc=pc.createDataChannel("echo");
      dc.binaryType="arraybuffer";
      dc.onopen=()=>{window.echo=new EchoClient(new Channel(dc));window.ready=true;};
    }
    await pc.setLocalDescription(sdp?await pc.createAnswer():await pc.createOffer());
    if(pc.iceGatheringState!=="complete") await new Promise(resolve=>{
      pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==="complete")resolve();};
      setTimeout(resolve,6000);
    });
    if(!pc.localDescription.sdp.includes("a=candidate:")) throw Error("No ICE candidates for "+transport);
    return pc.localDescription.toJSON();
  },{transport,password,sdp});
}
async function path(p) {
  return p.evaluate(async()=>{
    const stats=await pc.getStats();
    const selected=[...stats.values()].find(r=>r.type==="transport"&&r.selectedCandidatePairId);
    const pair=stats.get(selected.selectedCandidatePairId);
    const local=stats.get(pair.localCandidateId);
    return {type:local.candidateType,relay:local.relayProtocol||null};
  });
}
const rows=[];
try {
  const a=await page("subscriber"), b=await page("reader");
  for(const route of ["direct","udp","tcp"]) {
    shape(0,0);
    const answer=await peer(b,route,await peer(a,route));
    await a.evaluate(s=>pc.setRemoteDescription(s),answer);
    await Promise.all([a,b].map(p=>p.waitForFunction(()=>window.ready,null,{timeout:15000})));
    const paths=await Promise.all([a,b].map(path));
    for (const x of paths) {
      if(route==="direct")assert.notEqual(x.type,"relay");
      else {assert.equal(x.type,"relay");assert.equal(x.relay,route);}
    }
    for (const [delay,loss] of [[0,0],[20,0],[20,1]]) {
      shape(delay,loss);
      const before=counters();
      const metrics=await a.evaluate(async()=>{
        const req=new EchoRequest({message:"x".repeat(4096)});
        const expected="echo: "+req.message;
        async function check(){
          const r=await echo.unary(req,{timeout:6000});
          if(r.message!==expected) throw Error("Incorrect Echo reply");
        }
        for(let i=0;i<5;i++)await check();
        const times=[];
        const start=performance.now();
        for(let i=0;i<60;i++){
          const t=performance.now();
          await check();
          times.push(performance.now()-t);
        }
        const elapsed=performance.now()-start;
        times.sort((a,b)=>a-b);
        return {calls:times.length,p50:+times[29].toFixed(2),p95:+times[56].toFixed(2),
          callsPerSecond:+(times.length*1000/elapsed).toFixed(2)};
      });
      const after=counters();
      const traffic=after.map((c,i)=>({packets:c.packets-before[i].packets,drops:c.drops-before[i].drops}));
      assert(traffic.every(x=>x.packets>=60),"bypassed shaped link");
      const current=await Promise.all([a,b].map(path));
      assert.deepEqual(current,paths);
      const row={route,delay,loss,...metrics,paths,traffic};
      console.error(route,delay,loss,metrics.p50,metrics.p95,traffic);
      rows.push(row);
    }
  }
  console.log(JSON.stringify({date:new Date().toISOString().slice(0,10),engine:"Chromium "+browsers[0].version(),
    platform:process.platform+" "+process.arch,bytes:4096,warmup:5,rows},null,2));
} finally {
  await Promise.all(browsers.map(b=>b.close()));
}
