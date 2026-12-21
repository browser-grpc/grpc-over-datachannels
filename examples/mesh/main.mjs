import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {once} from "node:events";
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {configuration,openMesh} from "./config.mjs";
import {inspect,check} from "./directory.mjs";
import {policy} from "./policy.mjs";

const require=createRequire(import.meta.url);
const read=file=>readFileSync(new URL(file,import.meta.url));
const info=peer=>({id:peer.id,udp:peer.r.udp,tcp:peer.r.tcp,expires:Number(peer.r.expires),
  capacity:peer.r.capacity,used:peer.r.used,via:peer.r.provider,transport:peer.r.transport,
  sequence:String(peer.r.sequence),rpc:peer.r.rpc,hint:peer.r.hint,relay:peer.r.relay,allocation:peer.r.allocation});

export async function dashboard(mesh,port=0) {
  const c=mesh.c;
  let origin;
  async function serve(req,res) {
    const send=(type,data)=>{res.writeHead(200,{"content-type":type});res.end(data);};
    const json=data=>send("application/json",JSON.stringify(data));
    res.setHeader("cache-control","no-store");
    res.setHeader("x-content-type-options","nosniff");
    res.setHeader("referrer-policy","no-referrer");
    res.setHeader("content-security-policy","default-src 'self'; frame-ancestors 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    check("http://"+req.headers.host===origin && (!req.headers.origin || req.headers.origin===origin));
    if(req.method==="GET") {
      if(req.url==="/") return send("text/html; charset=utf-8",read("dashboard.html"));
      if(req.url==="/dashboard.mjs") return send("text/javascript",read("dashboard.mjs"));
      if(req.url==="/jsQR.js" && c.qr) return send("text/javascript",readFileSync(require.resolve("jsqr")));
      if(req.url==="/status") return json({...mesh.status(),contacts:mesh.dir.contacts().map(p=>({...info(p),link:mesh.links.get(p.id)})),referrals:mesh.dir.referrals().map(info),
        options:{heartbeat:c.heartbeat,tcpHeartbeat:c.tcpHeartbeat,verify:c.verify,ttl:c.ttl,
          threshold:c.threshold,advertise:c.advertise,relay:c.relay,discovery:c.discovery}});
      res.writeHead(404).end();
      return;
    }
    check(req.method==="POST" && req.headers.origin===origin && req.headers["content-type"]==="application/json");
    let text="";
    req.setEncoding("utf8");
    for await(const chunk of req) {text+=chunk;check(text.length<=65536);}
    const data=JSON.parse(text);
    switch(req.url) {
      case "/show": {
        const code=mesh.invitation();
        const {default:qr}=await import("qrcode");
        const image=await qr.toDataURL(code,{errorCorrectionLevel:"L",scale:5});
        return json({code,image,...info(inspect(code,c.mesh,c.local))});
      }
      case "/inspect":
        check(c.qr);
        return json(info(await mesh.dir.validate(data.code,true)));
      case "/join":
        check(c.qr);
        return json({id:await mesh.join(data.code)});
      case "/approve": {
        const peer=mesh.dir.pending.get(data.id);
        check(peer && String(peer.r.sequence)===data.sequence,"Contact changed");
        return json({id:await mesh.join(peer.code)});
      }
      case "/settings": {
        const next=policy({}, {...c,heartbeat:data.heartbeat,threshold:data.threshold,
          tcpHeartbeat:data.tcpHeartbeat,verify:data.verify,ttl:data.ttl});
        Object.assign(c,next);
        mesh.reset();
        return json({ok:true});
      }
      case "/recover":
        mesh.reset();
        mesh.schedule(0);
        return json({ok:true});
      default: res.writeHead(404).end();
    }
  }
  const server=createServer((req,res)=>serve(req,res).catch(()=>{
    if(!res.headersSent) res.writeHead(400,{"content-type":"application/json"});
    res.end('{"error":"Request rejected. Check consent, membership, expiry and settings."}');
  }));
  server.listen(port,"127.0.0.1");
  await once(server,"listening");
  origin="http://127.0.0.1:"+server.address().port;
  return {origin,close:()=>server.close()};
}

export async function launch(defaults={},env=process.env) {
  const c=configuration(env,defaults);
  const mesh=await openMesh(c);
  const monitor=!!env.GRPC_DC_MONITOR_URL;
  const log=monitor?console.error:console.log;
  mesh.on("warning",msg=>console.error("Mesh recovery:",msg));
  mesh.on("status",s=>{
    if(monitor) {
      console.log("mesh",s.state,s.peers,Number(!!s.endpoints.udp),Number(!!s.endpoints.tcp),
        s.missed,s.recoveries,Number(s.relay),Number(!!s.allocation));
      console.log("ready",Number(s.state==="online" || !!s.allocation));
    }
  });
  let page;
  try {page=await dashboard(mesh,Number(env.GRPC_DC_MESH_DASHBOARD||0));}
  catch(err) {await mesh.close();throw err;}
  log("Mesh dashboard "+page.origin);
  let stopping=false;
  const stop=async()=>{
    if(stopping)return;
    stopping=true;
    page.close();
    await mesh.close();
    process.exit(0);
  };
  process.once("SIGTERM",stop);
  process.once("SIGINT",stop);
  return mesh;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv[2]==="enroll") {
    const {enroll}=await import("./zk.mjs");
    console.log(enroll(process.argv[3]));
  } else await launch();
}
