// SSH carries the fixture, response code and test diagnostics only.
// Every RPC must reach the Echo listener directly over UDP.
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomBytes} from "node:crypto";
import {discover,open} from "../examples/trust/mobile.mjs";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {requireConnection,requireConnectEvidence,safariCases,loopbackCases} from "./invite-gate.mjs";
import {compareListeners} from "./invite-ports.mjs";
import {leaseLanRoute,withWifi,nativeProbe,macLanAddress} from "./invite-mac.mjs";
import {StunMessage} from "../webrtc/js/stun.js";
import {usable} from "../examples/mesh/directory.mjs";
import {mappings} from "../examples/rendezvous/port-check.mjs";
import {decodeInvite} from "../examples/rendezvous/invite.mjs";
import {gatewayInfo,ipv6,stunEndpoints} from "../examples/rendezvous/routes.mjs";
import {safariBundle} from "./build-invite.mjs";
import {ipv6Check,checkBrowserV6} from "./invite-ipv6.mjs";
import {connectFixture} from "./safari-service.mjs";
import {fallback,natFault} from "./safari-paths.mjs";

async function exercise(png,probe,internet,compare,localStun,scenario) {
  const el=id=>document.getElementById(id);
  const result={};
  let stats;
  const wait=async condition=>{
    const end=Date.now()+(scenario==="nat"?80000:internet?55000:35000);
    while(!condition()){
      if(Date.now()>end) throw Error("timeout");
      await new Promise(resolve=>setTimeout(resolve,120));
    }
  };
  try {
    const peers=[],opened=[];
    window.RTCPeerConnection=class extends RTCPeerConnection {
      createDataChannel(...args){
        const dc=super.createDataChannel(...args);
        dc.addEventListener("open",()=>opened.push({peer:this,time:performance.now()}),{once:true});
        return dc;
      }
      constructor(options){
        super(localStun?{...options,iceServers:localStun.map(urls=>({urls}))}:options);
        peers.push(this);
        if(internet && peers.length===1) {
          result.mapped=0;
          this.addEventListener("icecandidate",({candidate:c})=>{
            if(c?.type==="srflx" && c.address?.includes(".")) result.mapped++;
          });
          stats=setInterval(async()=>{
            try {
              let sent=0,received=0;
              for(const row of (await this.getStats()).values()) {
                if(row.type!=="candidate-pair") continue;
                sent+=row.requestsSent||0;
                received+=row.responsesReceived||0;
              }
              result.sent=Math.max(result.sent||0,sent);
              result.responses=Math.max(result.responses||0,received);
            } catch {} // The peer can close between samples.
          },300);
        }
      }
    };
    const transfer=new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(png),c=>c.charCodeAt(0))],"invite.png",{type:"image/png"}));
    el("photo").files=transfer.files;
    el("photo").dispatchEvent(new Event("change"));
    await wait(()=>!el("dial").disabled);
    result.image=true;
    if(internet) {
      el("two").checked=true;
      el("seconds").value=15;
      el("retries").value=0;
    }
    el("keep").checked=!internet;
    const started=performance.now();
    el("dial").click();
    const passed=()=>el("result").textContent.includes("4 RPC modes passed");
    if(internet) {
      await wait(()=>el("reply").textContent || passed() || !el("dial").disabled);
      if(el("reply").textContent) {
        result.replyMs=Math.round(performance.now()-started);
        const reply=await fetch(location.pathname+"/reply",{method:"POST",body:el("reply").textContent});
        result.accepted=reply.ok;
      }
      await wait(()=>!el("dial").disabled);
      result.first=passed();
      result.elapsedMs=Math.round(performance.now()-started);
    } else {
      if(scenario==="nat") await window.punch(el("code").value);
      await wait(()=>opened.length===1 && passed());
      result.first=true;
      result.setupMs=Math.round(opened[0].time-started);
      result.elapsedMs=Math.round(performance.now()-started);
      const lost=performance.now();
      if(scenario==="nat") await window.resetMapping();
      else opened[0].peer.close();
      await wait(()=>opened.length===2 && passed());
      result.recoveryMs=Math.round(opened[1].time-lost);
      result.attempts=peers.length;
      result.reconnected=true;
      el("cancel").click();
      await wait(()=>!el("dial").disabled);
    }
    result.direct=peers.every(p=>(p.getConfiguration().iceServers||[]).every(s=>[s.urls].flat().every(url=>url.startsWith("stun:"))));
    result.stopped=true;
    clearInterval(stats);
    if(compare) result.mappings=await mappings().catch(()=>({unavailable:true}));
    if(probe) result.v6=await checkBrowserV6(probe).catch(()=>({unavailable:true}));
  } catch(error){result.error=error.name;}
  clearInterval(stats);
  const response=await fetch(location.pathname,{method:"POST",body:JSON.stringify(result)});
  const next=await response.text();
  if(response.ok && /^\/[a-f0-9]{40}$/.test(next)) location.replace(next);
}

const internet=process.env.DIRECT_HOTSPOT==="1";
const wifi=process.env.DIRECT_MAC_WIFI==="1";
const local6=process.env.DIRECT_LOCAL_IPV6==="1";
if(local6 && (internet || wifi)) throw Error("Use local IPv6 only on the LAN");
const route6=process.env.DIRECT_LAN_IPV6_ROUTE==="1";
if(route6 && (!local6 || !ipv6() || !process.env.MOBILE_SSH_HOST || process.platform!=="linux"))
  throw Error("The temporary route requires Linux, local IPv6 and the Mac SSH fixture");
const diagnose=local6 || process.env.DIRECT_DIAGNOSE_IPV6==="1";
const compareLan=process.env.DIRECT_COMPARE_PORTS==="1";
if(compareLan && (internet || (diagnose && !local6) || wifi)) throw Error("Port comparison runs only on the LAN");
const rounds=Number(process.env.DIRECT_ROUNDS||1);
if(!Number.isInteger(rounds) || rounds<1 || rounds>20 || (!internet && wifi))
  throw Error("Use 1–20 rounds. Managed Wi-Fi requires hotspot mode");
const release=process.env.SAFARI_RELEASE==="1";
if(release && (internet || wifi || !compareLan || !local6 || process.env.DIRECT_ANDROID_AVD || process.env.DIRECT_ANDROID_ONLY))
  throw Error("Safari release checks require local iOS simulators and LAN diagnostics");
// A co-located server exercises real IPv6 sockets on the simulator host.
// Keep this result independent of the routed LAN probe and fault tests.
const loopback=process.argv.includes("--ipv6-loopback");
if(loopback && (process.platform!=="darwin" || process.env.MOBILE_SSH_HOST || release ||
    internet || wifi || compareLan || diagnose || rounds!==1 ||
    process.env.DIRECT_ANDROID_AVD || process.env.DIRECT_ANDROID_ONLY))
  throw Error("IPv6 loopback requires a local Mac and Safari simulators only");
const bundle=(out,scenario)=>safariBundle(out,scenario,{prebuilt:loopback});
const scenarios=loopback?loopbackCases:Array(rounds).fill("direct");
if(release) scenarios.push(...safariCases);

async function fixture(out,html,round,scenario) {
  const address=loopback?"::1":internet?undefined:process.env.DIRECT_LAN || (await gatewayInfo()).local;
  const dcs1=scenario==="connect-dcs1";
  const service=scenario==="connect" || dcs1 ? await connectFixture(dcs1) : null;
  const listener=await start(internet?{out,servers:await stunEndpoints()}:{out,fixture:true,address,serve:service?.serve})
    .catch(error=>{service?.close();throw error;});
  let v6,controls,fault,restore;
  const close=async()=>{restore?.();service?.close();fault?.close();controls?.close();await listener.close();await v6?.close();};
  try {
    const code=l=>readFileSync(join(l.dir,"message.txt"),"utf8");
    const invite=decodeInvite(code(listener));
    const {descriptor}=invite;
    if(loopback && (listener.socket.address().address!=="::1" || descriptor.host!=="::1"))
      throw Error("Expected an IPv6 loopback-only listener and invitation");
    const loop=loopback && await ipv6Check(listener.socket,code(listener),{local:true});
    if(scenario==="fallback") fault=await fallback(invite);
    if(compareLan) {
      const remote=await macLanAddress();
      if(scenario==="nat") fault=await natFault(invite,remote,listener.socket);
      controls=await compareListeners(address,remote,fault?.socket||listener.socket,descriptor.icePwd);
    }
    const image=fault?.png||readFileSync(join(listener.dir,"invite.png"),"base64");
    const native=wifi && round===1 ? await nativeProbe(listener.socket,descriptor) : null;
    let probe,native6;
    if(round===1 && diagnose && ipv6()) {
      v6=await start({out,address:ipv6()});
      if(wifi || (local6 && process.env.MOBILE_SSH_HOST)) {
        try {native6=await nativeProbe(v6.socket,decodeInvite(code(v6)).descriptor,{local:local6});}
        catch {native6={report:{unavailable:true}};}
      }
      if(route6) {
        const desc=decodeInvite(code(v6)).descriptor;
        if(!native6?.address) throw Error("No Mac IPv6 probe");
        restore=leaseLanRoute(desc.host,native6);
        if(restore) {
          const before=native6;
          await new Promise(resolve=>setTimeout(resolve,2500));
          native6=await nativeProbe(v6.socket,desc,{local:true});
          native6.report.before=before.report;
          if(native6.address!==before.address) throw Error("Mac IPv6 address changed");
        }
        if(!native6.report.toServer || !native6.report.toMac) throw Error("No bidirectional LAN IPv6 path");
      }
      probe=await ipv6Check(v6.socket,code(v6),{local:local6});
      probe.options.prime=wifi && Boolean(native6?.address);
    }
    if(service || scenario==="nat") html=clientPage(await bundle(out,scenario),dcs1);
    if(service) html+="<script>window.testToken="+JSON.stringify(service.token)+"</script>";
    const page=html+"<script>"+mappings.toString()+";"+checkBrowserV6.toString()+";("+exercise.toString()+")("+
      JSON.stringify(image)+","+JSON.stringify(probe?.options||null)+","+internet+","+Boolean(native)+","+
      JSON.stringify(controls?.urls||((local6 || loopback)?[]:null))+","+JSON.stringify(scenario)+")</script>";
    let checks=0,verified=0,reply,firstCheckMs;
    const peers=new Set(),application=new Set(),primed=new Set();
    let begun;
    listener.socket.on("message",(buf,from)=>{
      if(!internet || buf.length<13) return;
      const ep=from.address+":"+from.port;
      if(from.address===descriptor.host || !usable(ep,false)) return;
      if(buf[0]===23 && peers.has(ep)) application.add(ep);
      if(buf.length<20 || buf.readUInt16BE(0)!==1 || buf.readUInt32BE(4)!==0x2112a442) return;
      checks++;
      if(StunMessage.decode(buf)?.checkIntegrity(buf,descriptor.icePwd)) {
        peers.add(ep);
        verified++;
        firstCheckMs??=Math.round(performance.now()-begun);
      }
    });
    return {page,close,control:fault?.control,loaded(){begun??=performance.now();},route:"/"+randomBytes(20).toString("hex"),
      async prime(body) {
        // Only the address already observed by the SSH-controlled native
        // IPv6 probe is eligible. Never allow arbitrary destinations.
        const [ip,port]=JSON.parse(body);
        if(!native6?.address || ip!==native6.address || !Number.isInteger(port) ||
           port<1024 || port>65535 || primed.size>=3 || primed.has(port)) throw Error("Bad IPv6 check");
        primed.add(port);
        await new Promise(r=>setTimeout(r,40));
        await new Promise((ok,fail)=>v6.socket.send(new StunMessage(17).encode(),port,ip,e=>e?fail(e):ok()));
      },
      async accept(body) {
        await listener.acceptReply(body);
        reply=body.trim().split("/")[4];
      },
      report() {
        return {...fault?.report(),...service?.report(),lanPorts:controls?.report(),native:native?.report,native6:native6?.report,ipv6Requests:probe?.requests(),ipv6Evidence:probe?.evidence(),
          ...(loop?{loopback6:loop.evidence()}:{}),
          ...(internet?{checks,verified,firstCheckMs,distinct:peers.size>0,
            matched:reply?application.has(reply):undefined,appData:application.size>0,
            samePublicIP:native && reply?reply.split(":")[0]===native.address:undefined}:{})};
      }};
  } catch(error) {await close();throw error;}
}

function clientPage(path,dcs1=false) {
  const html=readFileSync(path,"utf8").replace("default-src 'none';","default-src 'none'; connect-src 'self';");
  // Only the local test page that embeds the codec needs Wasm compilation.
  return dcs1?html.replace("script-src 'unsafe-inline'","script-src 'unsafe-inline' 'wasm-unsafe-eval'"):html;
}

async function run(target,signal) {
  const out=mkdtempSync(join(tmpdir(),"mobile-direct-"));
  let active,host,timer,origin,pending;
  const cancel=()=>active?.result?.reject(signal.reason);
  signal?.addEventListener("abort",cancel);
  const server=createServer(async(req,res)=>{
    const current=active;
    const prime=wifi && req.url===current?.route+"/v6" && req.method==="POST";
    const reply=internet && req.url===current?.route+"/reply" && req.method==="POST";
    const command=current?.control && req.method==="POST" &&
      ["mapping","punch","reset"].find(c=>req.url===current.route+"/"+c);
    if(!current || (!command && !reply && !prime && req.url!==current.route) || req.headers.host!==new URL(origin).host)
      return res.writeHead(404).end();
    res.setHeader("cache-control","no-store");
    if(req.method==="GET") {
      current.loaded();
      host?.emit("loaded");
      return res.writeHead(200,{"content-type":"text/html; charset=utf-8"}).end(current.page);
    }
    if(req.method!=="POST" || req.headers.origin!==origin) return res.writeHead(403).end();
    try {
      let body="";
      for await(const chunk of req) {
        body+=chunk;
        if(body.length>1024) throw Error("Invalid report");
      }
      if(current!==active) return res.writeHead(410).end();
      if(command) return res.end(await current.control(command,body));
      if(reply || prime) {
        if(prime) await current.prime(body);
        else await current.accept(body);
        res.end("OK");
      } else current.result.resolve({data:JSON.parse(body),res});
    } catch {res.writeHead(400).end();}
  });
  try {
    const html=clientPage(await bundle(out,"direct"));
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    origin="http://127.0.0.1:"+server.address().port;
    let closed;
    for(let round=1;round<=scenarios.length;round++) {
      const scenario=scenarios[round-1];
      signal?.throwIfAborted();
      active=await fixture(out,html,round,scenario);
      signal?.throwIfAborted();
      active.result=Promise.withResolvers();
      if(!host) {
        host=open(target,origin+active.route);
        closed=once(host,"close");
      } else pending.end(active.route);
      timer=setTimeout(()=>active.result.reject(Error("Mobile browser timed out")),150000);
      const {data,res}=await Promise.race([active.result.promise,closed.then(()=>{throw Error("Mobile host exited");})]);
      clearTimeout(timer);
      pending=res;
      const report=active.report();
      console.log(JSON.stringify({target:target.label,round,rounds:loopback?scenarios.length:rounds,scenario,...data,...report}));
      if(round===1 && route6 && !data.v6?.opened) throw Error("Required Safari IPv6 connection failed");
      if(round===1 && local6 && !data.v6?.opened) console.error(target.label+" local IPv6 unavailable or did not open a channel");
      if(compareLan && report.lanPorts?.reuse==="unknown") throw Error(target.label+" incomplete LAN port observations");
      if(scenario==="fallback" && !(report.dropped6>0 && data.attempts===4))
        throw Error(target.label+" missing dual-stack fallback evidence");
      if(scenario==="connect" || scenario==="connect-dcs1")
        requireConnectEvidence(report,scenario==="connect-dcs1");
      if(scenario==="nat" && !(report.primed && report.dropped>0 && report.translated && report.delayMs>=1500))
        throw Error(target.label+" missing NAT reset or coordinated setup evidence");
      try {requireConnection(data,report,internet);}
      catch(error) {throw Error(target.label+" failed on round "+round+": "+error.message);}
      await active.close();
      active=null;
    }
    pending.end();
    if(loopback) console.error(target.label+" completed IPv6 loopback scenarios");
    else console.error(target.label+" passed "+rounds+"/"+rounds+" consecutive direct connections");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort",cancel);
    server.close();
    server.closeAllConnections();
    await active?.close();
    rmSync(out,{recursive:true,force:true});
    if(host) {
      const closed=host.exitCode===null && !host.signalCode ? once(host,"close"):Promise.resolve([host.exitCode]);
      host.stdin.end();
      const stop=setTimeout(()=>host.kill(),35000);
      const [code]=await closed;
      clearTimeout(stop);
      if(code!==0) throw Error("Mobile host did not shut down cleanly");
    }
  }
}

const targets=process.env.DIRECT_ANDROID_ONLY==="1"?[]:discover("ios");
if(process.env.DIRECT_ANDROID_AVD) {
  if(!/^[a-zA-Z0-9_-]+$/.test(process.env.DIRECT_ANDROID_AVD)) throw Error("Invalid Android AVD name");
  process.env.MOBILE_AVD=process.env.DIRECT_ANDROID_AVD;
  targets.push(...discover("android"));
}
if(!targets.length) throw Error("Set DIRECT_ANDROID_AVD for Android-only checks");
for(const target of targets) {
  try {if(wifi) await withWifi(signal=>run(target,signal)); else await run(target);}
  catch(error) {console.error(error.message);process.exitCode=1;}
}
