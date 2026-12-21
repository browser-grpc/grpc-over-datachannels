import {spawn,execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {appendFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {connect as tlsConnect} from "node:tls";
import {createServer,connect} from "node:net";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {room,turnServers} from "./carrier-room.mjs";

const work=mkdtempSync(join(tmpdir(),"dc-carriers-"));
const children=[];
function start(command,args) {
  const child=spawn(command,args,{stdio:["ignore","ignore","pipe"],cwd:work});
  children.push(child);
  return child;
}
async function port() {
  const s=createServer();
  s.listen(0,"127.0.0.1");
  await once(s,"listening");
  const value=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return value;
}
// Browsers require a publicly trusted TURN certificate. Exercise a separate
// native Direct pair with the ephemeral coturn certificate as its sole root.
async function nativeTLS(tls,username,credential) {
  const path=join(work,"client");
  writeFileSync(path,username+"\n"+credential+"\n",{mode:0o600});
  const env={PATH:process.env.PATH,GRPC_DC_RELAY_MODE:"relay",GRPC_DC_RELAY_CREDENTIALS:path,
    GRPC_DC_RELAY_ONCE:"1",GRPC_DC_RELAY_ADDR:"127.0.0.1:"+tls,GRPC_DC_RELAY_TRANSPORT:"tls",
    GRPC_DC_RELAY_TLS_NAME:"localhost",GRPC_DC_RELAY_CA:join(work,"turn.crt")};
  const root=fileURLToPath(new URL("../webrtc/rust/target/release/",import.meta.url));
  const sidecar=join(root,"examples/direct_sidecar");
  async function line(command,args,prefix,config={}) {
    const child=spawn(command,args,{env:config,stdio:["ignore","pipe","pipe"]});
    children.push(child);
    let reason="";
    child.stderr.on("data",bytes=>{reason=(reason+bytes).slice(-500);});
    const reader=createInterface({input:child.stdout});
    const timer=setTimeout(()=>child.kill(),15000);
    try {
      for await(const text of reader) if(text.startsWith(prefix)) return text.slice(prefix.length);
      throw Error("No "+prefix+"response from "+command+" "+reason.replaceAll(credential,"[redacted]"));
    } finally {clearTimeout(timer);}
  }
  const echo=createServer(s=>{s.on("error",()=>s.destroy());s.pipe(s);});
  echo.listen(0,"127.0.0.1");
  await once(echo,"listening");
  try {
    const ma=await line(sidecar,["listen","--tcp","127.0.0.1:"+echo.address().port,"--udp","127.0.0.1:0"],"MULTIADDR ");
    const addr=await line(join(root,"dc-relay"),["expose","127.0.0.1:"+ma.split("/")[4]],"RELAY ",env);
    const target=await line(sidecar,["dial","--multiaddr",ma,"--tcp","127.0.0.1:0"],"TCP ",
      {...env,GRPC_DC_RELAY_ENDPOINT:addr});
    const socket=connect(Number(target.split(":")[1]),"127.0.0.1");
    socket.setTimeout(15000,()=>socket.destroy(Error("TLS relay timed out")));
    const frame=Buffer.concat([Buffer.from([0,0,0,32]),randomBytes(32)]);
    const start=performance.now();
    socket.write(frame);
    let response=Buffer.alloc(0);
    for await(const bytes of socket) {
      response=Buffer.concat([response,bytes]);
      if(response.length>=frame.length) break;
    }
    assert.deepEqual(response,frame);
    const echoMs=Math.round(performance.now()-start);
    console.log("Verified native Direct echo via coturn TLS in "+echoMs+" ms");
    if(process.env.NETWORK_REPORT) appendFileSync(process.env.NETWORK_REPORT,
      JSON.stringify({scope:"fixture",mode:"native-tls",echoMs})+"\n",{mode:0o600});
  } finally {echo.close();}
}
async function coturn() {
  const listen=await port(),tls=await port();
  const credential=randomBytes(20).toString("hex"),username="tester";
  execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes","-days","1","-subj","/CN=localhost",
    "-addext","subjectAltName=DNS:localhost,IP:127.0.0.1","-keyout","turn.key","-out","turn.crt"],{cwd:work,stdio:"ignore"});
  writeFileSync(join(work,"turn.conf"),[
    "listening-ip=127.0.0.1","relay-ip=127.0.0.1","listening-port="+listen,"tls-listening-port="+tls,
    "realm=localhost","user="+username+":"+credential,"lt-cred-mech","no-cli","no-dtls","no-tcp-relay",
    "allow-loopback-peers","denied-peer-ip=0.0.0.0-255.255.255.255","allowed-peer-ip=127.0.0.1",
    "cert="+work+"/turn.crt","pkey="+work+"/turn.key","pidfile="+work+"/turn.pid","relay-threads=1",
  ].join("\n")+"\n",{mode:0o600});
  const process=start("turnserver",["-c",join(work,"turn.conf")]);
  process.stderr.resume();
  await once(process,"spawn");
  // A running coturn process may still be generating keys or opening listeners.
  // Check the actual certificate before attempting the first allocation.
  const end=Date.now()+12000;
  for(;;) {
    if(process.exitCode!==null) throw Error("Local coturn stopped");
    const probe=tlsConnect({host:"127.0.0.1",port:tls,servername:"localhost",ca:readFileSync(join(work,"turn.crt"))});
    probe.setTimeout(2000,()=>probe.destroy(Error("TLS startup timeout")));
    try {
      await once(probe,"secureConnect");
      break;
    } catch(error) {
      if(Date.now()>=end || error.code!=="ECONNREFUSED") throw error;
      await sleep(150);
    } finally {probe.destroy();}
  }
  await nativeTLS(tls,username,credential);
  return new Map(["udp","tcp"].map(mode=>[mode,[{urls:"turn:127.0.0.1:"+listen+"?transport="+mode,username,credential}]]));
}
async function tunnel(local) {
  if(process.argv.includes("--localxpose")) {
    if(process.env.CARRIER_ORIGIN || process.argv.includes("--cloudflared"))
      throw Error("Choose only one signaling tunnel");
    const path="/run/secrets/loclx";
    const token=readFileSync(path,"utf8").trim();
    if(!token || /\s/.test(token)) throw Error("Expected a LocalXpose token in "+path);
    const child=spawn("loclx",["tunnel","--raw-mode","http","--https-redirect","--to",new URL(local).host],
      {cwd:work,stdio:["ignore","pipe","pipe"],env:{PATH:process.env.PATH,HOME:work,ACCESS_TOKEN:token}});
    children.push(child);
    // Never echo CLI diagnostics, which can contain account details.
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("LocalXpose did not announce a tunnel within 45 seconds")),45000);
      const stopped=()=>{clearTimeout(timer);reject(Error("LocalXpose stopped. Check the token and tunnel quota."));};
      child.once("error",stopped);
      child.once("exit",stopped);
      for(const stream of [child.stdout,child.stderr]) {
        const lines=createInterface({input:stream});
        lines.on("line",line=>{
          const name=line.match(/(?:^|[\s"'=]|https?:\/\/)([a-z0-9-]+(?:\.[a-z0-9-]+)*\.loclx\.io)(?=$|[\s"/':,])/i);
          if(name) {
            clearTimeout(timer);
            resolve("https://"+name[1].toLowerCase());
          }
        });
      }
    });
  }
  if(process.env.CARRIER_ORIGIN) {
    const url=new URL(process.env.CARRIER_ORIGIN);
    if(url.protocol!=="https:" || url.origin!==process.env.CARRIER_ORIGIN) throw Error("Expected bare HTTPS origin");
    console.log("Forward "+url.origin+" to "+local);
    return url.origin;
  }
  if(!process.argv.includes("--cloudflared")) throw Error("Choose --cloudflared or provide CARRIER_ORIGIN");
  const child=start("cloudflared",["tunnel","--no-autoupdate","--url",local]);
  await once(child,"spawn");
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error("Tunnel did not start")),45000);
    child.on("exit",()=>{clearTimeout(timer);reject(Error("Tunnel stopped"));});
    child.stderr.on("data",data=>{
      const match=String(data).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if(match) {clearTimeout(timer);resolve(match[0]);}
    });
  });
}
try {
  const mode=process.argv[2];
  const modes=new Map();
  if(mode==="--local") {
    modes.set("direct",[]);
    for(const [name,servers] of await coturn()) modes.set(name,servers);
  } else if(mode==="--phones" || mode==="--relay" || mode==="--phones-relay") {
    if(mode==="--phones") modes.set("direct",[{urls:["stun:stun.cloudflare.com:3478","stun:stun.l.google.com:19302"]}]);
    if(process.env.TURN_ICE_FILE) for(const [name,server] of turnServers(process.env.TURN_ICE_FILE))
      modes.set(name,[server]);
    if(!modes.size) throw Error("Set TURN_ICE_FILE to a short-lived ICE credentials file");
  } else throw Error("Choose --local, --phones, --phones-relay or --relay");
  const phones=mode.startsWith("--phones");
  await room({modes,auto:!phones,loopback:mode==="--local",
    report:process.env.NETWORK_REPORT,origin:phones?tunnel:null});
} finally {
  children.forEach(child=>child.kill());
  rmSync(work,{recursive:true,force:true});
}
