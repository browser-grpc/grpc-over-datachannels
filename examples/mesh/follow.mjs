// A stable local framed TCP endpoint for Direct clients in any runtime.
// A new signed allocation creates a fresh DTLS channel. Never replay bytes
// across sessions: calls already in flight see their connection close.
import net from "node:net";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {once} from "node:events";
import {endpoint,seconds} from "./directory.mjs";
import {environment,routeFor,transports} from "./providers.mjs";

export class Follower {
  constructor(mesh) {
    this.mesh=mesh;
    this.sockets=new Set();
    this.attempts=0;
    this.connections=0;
    this.server=net.createServer({pauseOnConnect:true},socket=>this.attach(socket));
    this.server.maxConnections=64;
  }
  async start() {
    this.server.listen(endpoint(this.mesh.c.dial));
    await once(this.server,"listening");
    this.server.on("error",()=>this.close());
    this.timer=setInterval(()=>this.refresh(),500);
    this.timer.unref();
  }
  status() {
    return {address:this.mesh.c.dial,state:this.state||"waiting",connections:this.connections,
      transport:this.route?.transport,provider:this.route?.profile.id};
  }
  candidates() {
    const {c,dir}=this.mesh;
    const r=dir.active.get(c.follow)?.r;
    if(!r || r.hint || r.expires<=seconds() || !r.allocation || !r.provider) return [];
    const profile=c.providers.get(r.provider), peer=dir.active.get(r.provider);
    if(!profile?.dial || !peer) return [];
    // A subscriber may name a provider, never supply its credentials, CA
    // or destination. Resolve the latter from the provider's own signature.
    const offered=routeFor(profile,peer,r.transport);
    if(!offered || offered.address!==r.allocationServer ||
       endpoint(r.allocation).host!==endpoint(offered.address).host) return [];
    const choices=transports(c,peer);
    if(c.transport==="auto" && choices.includes(r.transport))
      choices.sort((a,b)=>Number(b===r.transport)-Number(a===r.transport));
    return choices.map(t=>routeFor(profile,peer,t)).filter(Boolean)
      .map(x=>({...x,allocation:r.allocation,key:x.key+"/"+r.allocation}));
  }
  refresh() {
    if(this.closed) return;
    const routes=this.candidates();
    if(this.route && routes.some(r=>r.key===this.route.key)) return;
    if(this.route) {
      this.stop();
      this.attempts=0;
      this.mesh.note("Direct route withdrawn");
    }
    if(!routes.length || Date.now()<this.retryAt) return;
    const route=routes[this.attempts%routes.length];
    const {c}=this.mesh;
    const child=spawn(c.sidecar,["dial","--multiaddr",c.multiaddr,"--tcp","127.0.0.1:0"],{
      env:{...environment(route,"dial"),GRPC_DC_RELAY_MODE:"relay",GRPC_DC_RELAY_ENDPOINT:route.allocation}});
    this.child=child;
    this.route=route;
    this.state="connecting";
    const failed=()=>{
      if(child!==this.child) return;
      this.stop();
      this.attempts++;
      this.retryAt=Date.now()+Math.min(30000,250*2**Math.min(this.attempts,7));
      this.mesh.note("Direct dial failed");
    };
    child.once("error",failed).once("exit",failed);
    this.deadline=setTimeout(failed,15000);
    createInterface({input:child.stdout}).on("line",s=>{
      if(child!==this.child || !s.startsWith("TCP 127.0.0.1:")) return;
      this.local=endpoint(s.slice(4));
      const socket=this.warm=net.connect(this.local);
      socket.on("error",()=>socket.destroy());
      this.warm.once("close",()=>{if(this.warm && child===this.child) failed();});
    });
    createInterface({input:child.stderr}).on("line",s=>{
      if(child!==this.child) return;
      if(s.startsWith("Direct dial failed")) return failed();
      if(s!=="relay route: forced" || this.state!=="connecting") return;
      clearTimeout(this.deadline);
      this.attempts=0;
      this.state="ready";
      this.connections++;
      this.mesh.note("Connected to Direct service via "+route.transport);
    });
  }
  attach(socket) {
    this.refresh();
    if(this.state!=="ready") return socket.destroy();
    const uplink=this.warm||net.connect(this.local);
    this.warm=null;
    this.sockets.add(socket);
    const close=()=>{
      this.sockets.delete(socket);
      socket.destroy();
      uplink.destroy();
    };
    for(const side of [socket,uplink]) side.on("error",close).on("close",close);
    socket.pipe(uplink).pipe(socket);
  }
  stop() {
    clearTimeout(this.deadline);
    this.state="waiting";
    this.route=null;
    this.child?.kill();
    this.child=null;
    this.warm?.destroy();
    this.warm=null;
    for(const socket of this.sockets) socket.destroy();
  }
  close() {
    this.closed=true;
    clearInterval(this.timer);
    this.server.close();
    this.stop();
  }
}
