// Optional local CI. SSH carries the fixture and diagnostics, never the RPCs.
import {spawn,execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {once} from "node:events";
import {networkInterfaces} from "node:os";
import {randomBytes} from "node:crypto";
import {createInterface} from "node:readline";
import {setTimeout as pause} from "node:timers/promises";
import {globalV6} from "../examples/rendezvous/routes.mjs";
import {usable} from "../examples/mesh/directory.mjs";

function mac(action) {
  const env=process.env;
  if(!env.MOBILE_SSH_HOST) throw Error("Set MOBILE_SSH_HOST for the Mac mini test");
  const args=["-o","BatchMode=yes","-o","ConnectTimeout=10","-o","ServerAliveInterval=10","-o","ServerAliveCountMax=2"];
  if(env.MOBILE_SSH_CONFIG) args.push("-F",env.MOBILE_SSH_CONFIG);
  const script=readFileSync(new URL("../scripts/invite-mac.py",import.meta.url),"base64");
  const remote='python3 -c "import base64;exec(base64.b64decode(\''+script+'\'))" '+action;
  const child=spawn("ssh",[...args,"--",env.MOBILE_SSH_HOST,remote],{stdio:["pipe","pipe","inherit"]});
  const closed=once(child,"close");
  child.stdin.on("error",()=>{}); // Exit code and missing responses are checked below.
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function read() {
    let timer;
    try {
      const line=await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error("Mac "+action+" timed out")),20000);
      })]);
      if(line.done) throw Error("Mac "+action+" stopped unexpectedly");
      return line.value;
    } finally {clearTimeout(timer);}
  }
  return {read,write:value=>child.stdin.write(value+"\n"),closed,end:()=>child.stdin.end()};
}

export async function macLanAddress() {
  const agent=mac("lan");
  try {return await agent.read();}
  finally {agent.end();await agent.closed;}
}

export async function withWifi(run,connect=mac) {
  const host=connect("wifi");
  let restored=false;
  const control=new AbortController();
  try {
    if(await host.read()!=="ready") throw Error("Wi-Fi not ready");
    console.error("Mac default route on Wi-Fi, SSH on Ethernet");
    host.closed.then(()=>control.abort(Error("Mac Wi-Fi lease ended early")),error=>control.abort(error));
    await run(control.signal);
    control.signal.throwIfAborted();
  } finally {
    host.end();
    try {restored=await host.read()==="restored";} finally {
      const [code]=await host.closed;
      if(!restored || code!==0) throw Error("Check Mac network order. Restoration was not confirmed.");
      console.error("Mac network order and Ethernet routes restored");
    }
  }
}

// Record only routing facts. Keep both IPv6 addresses out of CI reports.
function returnRoute(host,remote) {
  if(process.platform!=="linux") return undefined;
  try {
    const [route]=JSON.parse(execFileSync("ip",["-6","-j","route","get",remote,"from",host],
      {encoding:"utf8",stdio:["ignore","pipe","ignore"]}));
    const local=networkInterfaces()[route.dev]?.find(entry=>entry.address===host);
    return {prefixLength:Number(local?.cidr?.split("/")[1])||undefined,
      viaGateway:Boolean(route.gateway),sameInterface:Boolean(local)};
  } catch {return {unavailable:true};}
}

// Use the exact listener socket advertised in the QR. Do not treat diagnostic
// traffic as ICE or as evidence of a successful browser connection.
export async function nativeProbe(socket,{host,port},{local=false}={}) {
  const key=randomBytes(12).toString("hex");
  const packet=Buffer.from("001100082112a442"+key+"8022000400000000","hex");
  const agent=mac(local?"lan6":"probe");
  const seen=new Set();
  let address,mappedPort,firstMs,begin;
  const receive=(buf,src)=>{
    if(src.address!==address || buf.length!==packet.length || !buf.subarray(0,-1).equals(packet.subarray(0,-1))) return;
    if(buf.at(-1)>=12) return;
    firstMs??=Math.round(performance.now()-begin);
    mappedPort??=src.port;
    seen.add(buf.at(-1));
  };
  try {
    agent.write(JSON.stringify([[host,port],key]));
    const [[ip,remotePort],stable]=JSON.parse(await agent.read());
    address=ip;
    const v6=host.includes(":");
    if(!Number.isInteger(remotePort)||remotePort<1024||remotePort>65535 ||
       !(v6?globalV6(ip):usable(ip+":"+remotePort,false)) || host===ip)
      throw Error("Expected distinct public endpoints");
    socket.on("message",receive);
    begin=performance.now();
    agent.write("start");
    await pause(40); // Let the hotspot see the first outbound packet before replying.
    for(let i=0;i<12;i++) {
      packet[packet.length-1]=i;
      await new Promise((resolve,reject)=>socket.send(packet,remotePort,ip,e=>e?reject(e):resolve()));
      await pause(120);
    }
    const toMac=Number(await agent.read());
    if(!Number.isInteger(toMac)||toMac<0||toMac>12) throw Error("Invalid probe result");
    return {address,report:{returnRoute:local?returnRoute(host,ip):undefined,stable,sentEach:12,toMac,toServer:seen.size,firstMs,
      portPreserved:mappedPort===undefined?undefined:mappedPort===remotePort}};
  } finally {
    socket.off("message",receive);
    agent.end();
    await agent.closed;
  }
}
