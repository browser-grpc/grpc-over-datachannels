import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {lookup} from "node:dns/promises";
import {networkInterfaces} from "node:os";
import {randomBytes} from "node:crypto";
import {isIPv4,isIPv6} from "node:net";
import {mapPort} from "../mesh/mapping.mjs";
import {usable} from "../mesh/directory.mjs";

const run=promisify(execFile);
export function globalV6(ip) {
  return isIPv6(ip) && /^[23][0-9a-f]{3}:/i.test(ip) && !/^2001:0?db8:/i.test(ip);
}
export function ipv6(interfaceName) {
  const interfaces=networkInterfaces();
  return (interfaceName?interfaces[interfaceName]||[]:Object.values(interfaces).flat())
    .find(n=>!n.internal && globalV6(n.address))?.address;
}
export async function stunEndpoints() {
  return Promise.all(["stun.l.google.com","stun.cloudflare.com"].map(async(host,i)=>
    (await lookup(host,{family:4})).address+":"+(i?3478:19302)));
}

// Router changes require an explicit opt-in and a gateway on the operator's LAN.
function lan(ip) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}
export async function gatewayInfo(ip,invoke=run) {
  if(ip && !lan(ip)) throw Error("Expected a private IPv4 gateway");
  async function route(...args) {
    const {stdout}=await invoke("ip",["route",...args],{timeout:2000});
    // A second default route can have a different source and interface.
    return stdout.trim().split("\n",1)[0];
  }
  const primary=ip?"":await route("show","default");
  const gateway=ip||primary.match(/^default via (\S+)/)?.[1];
  if(!lan(gateway)) throw Error("No local IPv4 gateway");
  const source=line=>line.match(/\bsrc (\S+)/)?.[1];
  const device=line=>line.match(/\bdev (\S+)/)?.[1];
  let local=source(primary);
  // Static routes often omit src. Ask the kernel which address it would
  // use to reach this gateway, without sending a packet to the router.
  if(!local) {
    const direct=await route("get",gateway);
    if(/\bvia\b/.test(direct) || !device(direct) || (!ip && device(direct)!==device(primary)))
      throw Error("No local IPv4 gateway");
    local=source(direct);
  }
  if(!lan(local)) throw Error("No local IPv4 gateway");
  return {gateway,local};
}
async function upnpc(args) {
  try {
    return (await run("upnpc",args,{timeout:6000,maxBuffer:65536})).stdout;
  } catch(error) {
    if(error.killed || !error.stdout) throw Error("UPnP unavailable");
    return error.stdout;
  }
}
export async function upnpLease({local,gateway},port,invoke=upnpc) {
  const discovery=await invoke(["-m",local,"-s"]);
  const url=discovery.match(/desc:\s+(http:\/\/[^\s]+)/)?.[1];
  if(!url || new URL(url).hostname!==gateway) throw Error("No matching gateway description");
  const opts=["-u",url];
  const status=await invoke([...opts,"-s"]);
  const ip=status.match(/ExternalIPAddress\s*=\s*([\d.]+)/)?.[1];
  if(!ip || !usable(ip+":"+port,false)) throw Error("UPnP has no public IPv4 address");
  const label="dc-"+randomBytes(6).toString("hex");
  let owned=false;
  return async ttl=>{
    const args=[...opts,"-e",label];
    if(!ttl) {
      if(owned) await invoke([...opts,"-d",String(port),"UDP"]);
      owned=false;
      return;
    }
    const response=await invoke([...args,"-a",local,String(port),String(port),"UDP",String(ttl)]);
    const match=response.match(/external ([\d.]+):(\d+) UDP is redirected to internal ([\d.]+):(\d+)/i);
    if(!match || match[3]!==local || +match[2]!==port || +match[4]!==port) throw Error("UPnP mapping failed");
    owned=true;
    return {addr:match[1]+":"+match[2],ttl};
  };
}

export async function acquire({port,router,servers,stun,mechanisms=["pcp","pmp","upnp"],mapper=mapPort,upnp=upnpLease}) {
  if(router) for(const method of mechanisms) {
    const nonce=randomBytes(12);
    let request,lease;
    try {
      request=method==="upnp"?await upnp(router,port):
        ttl=>mapper({gateway:router.gateway+":5351",discovery:method},"udp",port,nonce,ttl);
      lease=await request(120);
      if(!lease.ttl || !usable(lease.addr,false)) throw Error("Non-public lease");
      return {method,addr:lease.addr,delay:Math.max(1000,Math.min(45000,lease.ttl*400)),
        refresh:async()=>{const next=await request(120);if(!next.ttl) throw Error("Lease expired");return next.addr;},
        release:()=>request(0)};
    } catch {
      if(lease?.ttl) await request(0).catch(()=>{});
    }
  }
  if(!servers.length) throw Error("No usable gateway lease or STUN servers");
  const addr=await stun();
  if(!usable(addr,false)) throw Error("No public IPv4 endpoint");
  return {method:"stun",addr,delay:15000,refresh:stun,release:async()=>{}};
}

// A change invalidates the previous invitation. A new listener rotates the
// certificate and ICE credentials. Never silently reuse an old address.
export function monitor(route,onLost) {
  let stopped=false,timer,pending;
  async function heartbeat() {
    let valid=false;
    try {valid=(await route.refresh())===route.addr;} catch {}
    if(stopped) return;
    if(valid) schedule();
    else onLost();
  }
  function schedule(){timer=setTimeout(()=>{pending=heartbeat();},route.delay);}
  schedule();
  return async()=>{
    stopped=true;
    clearTimeout(timer);
    await pending;
    await route.release();
  };
}
