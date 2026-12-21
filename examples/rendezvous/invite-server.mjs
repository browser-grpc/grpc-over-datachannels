// Temporary Echo listener. It never serves a web page or dials a peer.
import {existsSync,readFileSync,statSync,mkdirSync,mkdtempSync,writeFileSync} from "node:fs";
import {qr} from "../mesh/invite-media.mjs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {Server} from "../../js/src/server.js";
import {serveRendezvous} from "../../js/src/rendezvous_server.js";
import {createEchoService} from "../../js/examples/echo_grpc_dc.js";
import {EchoResponse} from "../../js/examples/echo_pb.js";
import {StunMessage,decodeMappedAddress} from "../../webrtc/js/stun.js";
import {endpoint,usable} from "../mesh/directory.mjs";
import {acquire,globalV6,ipv6,monitor,gatewayInfo,stunEndpoints} from "./routes.mjs";
import {networkInterfaces} from "node:os";
import {isIPv6} from "node:net";
import {readQr,replyHandler} from "./prime.mjs";
import {Certificate} from "../../webrtc/js/x509.js";
import {encodeDual,encodeInvite,now} from "./invite.mjs";


async function binding(socket,addr) {
  const {host,port}=endpoint(addr);
  const request=new StunMessage(1);
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(null),2500);
    function finish(value) {
      clearTimeout(timer);
      socket.off("message",receive);
      if(value) resolve(value);
      else reject(Error("No usable STUN response from the listener socket"));
    }
    function receive(data,src) {
      if(src.port!==port || src.address!==host || !data.subarray(8,20).equals(request.transactionId)) return;
      const reply=StunMessage.decode(data);
      const mapped=reply?.type===257 && decodeMappedAddress(reply,true);
      if(mapped) finish(mapped.address+":"+mapped.port);
    }
    socket.on("message",receive);
    socket.send(request.encode(),port,host,err=>{if(err) finish(null);});
  });
}

export async function discover(socket,servers) {
  if(!servers.length || servers.length>4) throw Error("Supply one to four STUN endpoints");
  const mappings=await Promise.all(servers.map(addr=>binding(socket,addr)));
  if(new Set(mappings).size!==1) throw Error("STUN mappings disagree. Configure a reachable port.");
  return mappings[0];
}

export async function start({address="0.0.0.0",port=0,dual,external,servers=[],out,fixture=false,router,mechanisms,onLost,onExpired,language,serve,deadline=Infinity}) {
  const v6=isIPv6(address);
  if(!fixture && Number(Boolean(external))+Number(Boolean(servers.length||router))+Number(v6)!==1)
    throw Error("Set DIRECT_PUBLIC to an IPv4:port or DIRECT_STUN to numeric STUN endpoints");
  if(dual && (v6 || !(globalV6(dual) || fixture && dual==="::1"))) throw Error("Expected an IPv6 alternate");
  const certificate=dual?Certificate.generate():undefined;
  const server=new Server();
  server.addService(createEchoService({
    async unary(req){return new EchoResponse({message:req.message});},
    async *serverStream(req){for(let i=0;i<Math.min(req.count,8);i++) yield new EchoResponse({index:i});},
    async clientStream(reqs){
      let count=0;
      for await(const req of reqs) {if(++count>8) throw Error("Too many requests");}
      return new EchoResponse({index:count});
    },
    async *bidi(reqs){for await(const req of reqs) yield new EchoResponse({message:req.message});}
  }));
  const backend=serve?{serve}:language?(await import("./stdio.mjs")).nativeServer(language,process.env.DIRECT_BUILD==="1"):server;
  const listener=await serveRendezvous(backend,{address,port,certificate,family:v6?"udp6":"udp4",onError:()=>{
    if(!fixture) console.error("Direct handshake failed. Check the invitation and network.");
  }});
  let stop,expiry,closed,watch,alternate;
  function close() {
    if(closed) return closed;
    clearTimeout(expiry);
    clearInterval(watch);
    alternate?.close();
    listener.close();
    if(language && !serve) backend.close();
    closed=stop?.().catch(()=>console.error("Router lease release failed"))||Promise.resolve();
    return closed;
  }
  try {
    const bound=listener.socket.address().port;
    let route;
    if(!v6 && !external && !fixture) {
      route=await acquire({port:bound,router,mechanisms,servers,stun:()=>discover(listener.socket,servers)});
    } else if(v6 && !fixture) {
      route={addr:address,delay:15000,release:async()=>{},
        refresh:async()=>Object.values(networkInterfaces()).flat().some(n=>n.address===address)?address:null};
    }
    if(route) stop=monitor(route,()=>{void close().then(()=>onLost?.());});
    if(!fixture && (v6?!globalV6(address):!usable(external||route.addr,false)))
      throw Error("A public UDP endpoint is required");
    const ep=fixture||v6?{host:address,port:bound}:endpoint(external||route.addr);
    const expires=Math.min(now()+600,deadline);
    const descriptor={...listener.descriptor(ep.host),port:ep.port};
    if(dual) {
      try {
        alternate=await serveRendezvous(backend,{address:dual,port:bound,family:"udp6",certificate,
          iceUfrag:descriptor.iceUfrag,icePwd:descriptor.icePwd,onError:()=>{}});
      } catch {console.error("IPv6 bind unavailable. Issuing an IPv4 invitation.");}
    }
    const code=alternate?encodeDual(alternate.descriptor(dual),descriptor,expires):encodeInvite(descriptor,expires);
    const acceptReply=replyHandler(listener.socket,{descriptor,expires});
    const image=await qr.toBuffer(code,{errorCorrectionLevel:"M",scale:9});
    mkdirSync(out,{mode:0o700,recursive:true});
    const dir=mkdtempSync(join(out,"invite-"));
    const save=(name,data)=>writeFileSync(join(dir,name),data,{mode:0o600});
    save("message.txt",code);
    save("invite.png",image);
    save("share.html",`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Share a direct invite</title><style>body{max-width:30rem;margin:auto;padding:20px;font:17px/1.5 system-ui;color:#132e35}img{width:100%}code{overflow-wrap:anywhere}a{color:#006355}</style>
<h1>Direct Echo invite</h1>Expires ${new Date(expires*1000).toUTCString()}. Only share with the intended recipient.
<img src="data:image/png;base64,${image.toString("base64")}" alt="Direct invitation QR code">
<a href="sms:?body=${encodeURIComponent(code)}">Compose text message</a> <button id="share" hidden>Share QR</button><p><code>${code}</code></p>
<script>
const button=document.getElementById("share");
if(navigator.share) {
  button.hidden=false;
  button.onclick=async()=>{
    const image=document.querySelector("img").src.split(",")[1];
    const file=new File([Uint8Array.from(atob(image),c=>c.charCodeAt(0))],"invite.png",{type:"image/png"});
    const files=[file];
    try {await navigator.share(navigator.canShare?.({files})?{files}:{text:document.querySelector("code").textContent});}
    catch {}
  };
}
</script>`);
    expiry=setTimeout(()=>{void close().then(()=>onExpired?.());},Math.max(0,expires*1000-Date.now()));
    if(!v6 && !fixture) {
      const seen=new Map();
      watch=setInterval(async()=>{
        for(const file of ["reply.txt","reply.png"]) {
          const path=join(dir,file);
          if(!existsSync(path)) continue;
          try {
            const stat=statSync(path);
            if(!stat.isFile() || stat.mtimeMs<=seen.get(file) || stat.size>4000000) continue;
            seen.set(file,stat.mtimeMs);
            const data=readFileSync(path);
            await acceptReply(file.endsWith("png")?readQr(data):data.toString());
            console.log("Return code accepted. Waiting for authenticated ICE and DTLS.");
          } catch {console.error("Could not accept reply. Supply a fresh code or QR.");}
        }
      },250);
    }
    return {dir,close,expires,acceptReply,method:alternate?"dual":v6?"ipv6":route?.method||"static",socket:listener.socket};
  } catch(err) {await close();throw err;}
}

export async function automatic(env=process.env) {
  if(env.DIRECT_LOCAL==="lan") return {address:(await gatewayInfo()).local,fixture:true};
  const dual=env.DIRECT_DUAL==="1";
  if(env.DIRECT_LOCAL==="1") return {address:"127.0.0.1",fixture:true,...(dual?{dual:"::1"}:{})};
  const extra=dual?(env.DIRECT_IPV6||ipv6(env.DIRECT_INTERFACE)):undefined;
  if(env.DIRECT_PUBLIC) return {external:env.DIRECT_PUBLIC,...(extra?{dual:extra}:{})};
  const auto=env.DIRECT_AUTO==="1";
  const address=env.DIRECT_IPV6 || (auto && !env.DIRECT_STUN && env.DIRECT_IPV4_ONLY!=="1" && ipv6(env.DIRECT_INTERFACE));
  if(address && !dual) {
    if(!globalV6(address)) throw Error("Supply an assigned global IPv6 address");
    return {address};
  }
  const servers=env.DIRECT_STUN?.split(",") || (auto?await stunEndpoints():[]);
  let router;
  if(env.DIRECT_MAP==="1") {
    try {router=await gatewayInfo(env.DIRECT_GATEWAY);}
    catch(e){if(!auto || env.DIRECT_GATEWAY) throw e;}
  }
  return {servers,router,...(extra?{dual:extra}:{})};
}

export async function runListener(env=process.env,serve) {
  let instance,stopped=false,timer,delay=1000,deadline=Infinity;
  const renew=env.DIRECT_RENEW==="1";
  function retry(reason) {
    if(stopped || now()+Math.ceil(delay/1000)>=deadline) return;
    console.error(reason+" Replacing the invitation in "+delay/1000+"s.");
    timer=setTimeout(()=>launch().catch(error=>retry(error.message)),delay);
    delay=Math.min(delay*2,30000);
  }
  async function launch() {
    const options=await automatic(env);
    instance=await start({...options,port:Number(env.DIRECT_PORT||(options.router?0:4001)),
      serve,language:serve?undefined:env.DIRECT_LANGUAGE,out:".local-ci/direct",deadline,
      onLost:()=>retry("Endpoint changed or expired."),
      onExpired:renew?()=>retry("Invitation expired."):undefined});
    if(!renew) deadline=instance.expires;
    delay=1000;
    if(stopped) return instance.close();
    console.log("Open "+instance.dir+"/share.html to compose a text or share invite.png.");
    if(!options.fixture && instance.method!=="ipv6") console.log("For two-way mode save the return message as reply.txt or reply.png in that folder.");
    if(instance.method==="ipv6") console.log("If IPv6 is unavailable on the other network, restart with DIRECT_IPV4_ONLY=1 and DIRECT_AUTO=1.");
    console.log(instance.method+" · UDP reachability unverified until a remote client connects. Expires "+new Date(instance.expires*1000).toISOString()+".");
  }
  function stop() {
    stopped=true;
    clearTimeout(timer);
    return instance?.close();
  }
  await launch();
  return stop;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const stop=await runListener();
  for(const signal of ["SIGINT","SIGTERM"]) process.once(signal,stop);
}
