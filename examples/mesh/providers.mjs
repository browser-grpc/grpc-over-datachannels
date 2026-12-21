// Only locally authorized relay identities may receive TURN requests.
// Credentials and TLS roots never enter a signed advertisement or dashboard.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {readFileSync} from "node:fs";
import {check,endpoint,usable,seconds} from "./directory.mjs";

export function profiles(path,role) {
  const rows=JSON.parse(readFileSync(path,"utf8"));
  check(Array.isArray(rows) && rows.length>0 && rows.length<=32,"Expected 1 to 32 providers");
  const map=new Map();
  for(const p of rows) {
    check(p && typeof p.id==="string" && /^[\w-]{59}$/.test(p.id) && !map.has(p.id),"Invalid relay identity");
    for(const k of ["listen","dial","ca","name"]) if(p[k]!==undefined)
      check(typeof p[k]==="string" && p[k].length>0 && p[k].length<=1024,"Invalid provider option");
    map.set(p.id,p);
  }
  check(rows.some(p=>p[role]),"Missing "+role+" credentials");
  return map;
}
export function environment(route,role) {
  const p=route.profile;
  const env={PATH:process.env.PATH,GRPC_DC_RELAY_ADDR:route.address,
    GRPC_DC_RELAY_TRANSPORT:route.transport,GRPC_DC_RELAY_CREDENTIALS:p[role]};
  if(route.transport==="tls") {
    if(p.ca) env.GRPC_DC_RELAY_CA=p.ca;
    if(p.name) env.GRPC_DC_RELAY_TLS_NAME=p.name;
  }
  return env;
}
export function transports(c,peer) {
  if(c.transport==="udp-tcp") return ["udp","tcp"];
  if(c.transport!=="auto") return [c.transport];
  const plain=peer && !peer.r.certificate.length;
  return ["udp",plain && c.local?"tcp":"tls"];
}
export function routeFor(profile,peer,transport) {
  if(!peer?.r.relay || peer.r.hint || peer.r.expires<=seconds()) return;
  const address=transport==="udp"?peer.r.udp:peer.r.tcp;
  if(!address || transport==="tls" && !peer.r.certificate.length ||
      transport==="tcp" && peer.r.certificate.length) return;
  return {profile,address,transport,key:[profile.id,address,transport].join("/")};
}
export function rank(mesh) {
  const {c,dir,links}=mesh;
  if(!c.pool) {
    const e=c.relayEnv,address=e.GRPC_DC_RELAY_ADDR;
    const profile={id:"",listen:e.GRPC_DC_RELAY_CREDENTIALS,ca:e.GRPC_DC_RELAY_CA,name:e.GRPC_DC_RELAY_TLS_NAME};
    return transports(c).map(transport=>({profile,address,transport,key:transport,score:0}));
  }
  const routes=[];
  for(const profile of c.providers.values()) {
    if(!profile.listen) continue;
    const peer=dir.active.get(profile.id);
    const link=links.get(profile.id);
    if(!peer || link?.failures>=c.threshold) continue;
    const {used,capacity}=peer.r;
    if(capacity && used>=capacity) continue;
    const cost=(link?.latency??250)+(capacity?used/capacity:0.5)*250+(link?.failures||0)*1000;
    for(const [index,transport] of transports(c,peer).entries()) {
      const route=routeFor(profile,peer,transport);
      if(route) routes.push({...route,score:Math.round(cost+index*30)});
    }
  }
  return routes.sort((a,b)=>a.score-b.score);
}

export class RelayPool {
  constructor(mesh) {
    this.mesh=mesh;
    this.failed=new Map();
  }
  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    const child=this.child;
    this.child=null;
    this.route=null;
    this.mesh.allocation="";
    child?.kill();
  }
  advertised() {
    if(!this.route || !this.mesh.allocation) return {};
    const {profile,address,transport}=this.route;
    return {provider:profile.id,allocationServer:address,transport};
  }
  notify() {
    const m=this.mesh;
    if(m.closed) return;
    m.publish();
    m.nextSync=0;
    m.setState(Object.keys(m.verified).length?"online":m.allocation?"relayed":"recovering");
    m.schedule(0);
  }
  reconcile(enable) {
    this.enabled=enable;
    const m=this.mesh,c=m.c;
    if(!enable || !c.target || m.closed) return this.stop();
    if(this.route) {
      if(!c.pool) return;
      const {profile,transport,key}=this.route;
      const next=routeFor(profile,m.dir.active.get(profile.id),transport);
      // Keep a healthy lease even when the provider stops accepting new clients.
      if(next?.key===key) return;
      this.stop();
      m.note("Provider withdrew its listener");
      this.notify();
    }
    const now=Date.now();
    const routes=rank(m);
    const route=routes.find(r=>(this.failed.get(r.key)?.until||0)<=now);
    clearTimeout(this.timer);
    if(!route) {
      const next=Math.min(...routes.map(r=>this.failed.get(r.key)?.until||Infinity));
      if(Number.isFinite(next)) this.timer=setTimeout(()=>this.reconcile(this.enabled),Math.max(10,next-now));
      return;
    }
    const child=spawn(c.binary,["expose",c.target],{
      env:{...environment(route,"listen"),GRPC_DC_RELAY_ONCE:"1"}});
    this.child=child;
    this.route=route;
    m.note("Allocating via "+route.transport+" "+route.address);
    child.stderr.resume();
    const lost=()=>{
      if(this.child!==child) return;
      const allocated=!!m.allocation;
      this.stop();
      const attempts=(this.failed.get(route.key)?.attempts||0)+1;
      if(this.failed.size>=128) this.failed.delete(this.failed.keys().next().value);
      this.failed.set(route.key,{attempts,until:Date.now()+Math.min(60000,1000*2**Math.min(attempts,6))});
      if(allocated && c.pool) {
        // A failed renewal of an active provider should favor a different
        // provider before trying every transport on the same broken host.
        for(const r of rank(m)) if(r.profile.id===route.profile.id && r.key!==route.key)
          this.failed.set(r.key,{attempts:1,until:Date.now()+10000});
      }
      m.note("Lost relay "+route.address);
      this.notify();
      this.reconcile(this.enabled);
    };
    this.deadline=setTimeout(lost,10000);
    child.once("error",lost).once("exit",lost);
    createInterface({input:child.stdout}).on("line",line=>{
      if(child!==this.child) return;
      const address=line.match(/^RELAY ([0-9.:]+)$/)?.[1];
      if(!address || !usable(address,c.local) || endpoint(address).host!==endpoint(route.address).host)
        return lost();
      clearTimeout(this.deadline);
      this.failed.delete(route.key);
      m.allocation=address;
      m.note("Allocated "+address+" over "+route.transport);
      this.notify();
    });
  }
}
