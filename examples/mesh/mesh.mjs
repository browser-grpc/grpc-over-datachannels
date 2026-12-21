import {sign,verify,randomBytes} from "node:crypto";
import {Follower} from "./follow.mjs";
import {RelayPool} from "./providers.mjs";
import {EventEmitter} from "node:events";
import {b64,check,Directory,endpoint,seconds,usable} from "./directory.mjs";
import {Mapper} from "./mapping.mjs";
import {Network,random,request,udpProbe} from "./network.mjs";

const kinds=["udp","tcp"];
const signed=(challenge,data)=>Buffer.from(JSON.stringify(["grpc-dc/mesh/exchange/v1",challenge,data]));
const nonce=s=>typeof s==="string" && /^[\w-]{32}$/.test(s);
function signature(state,challenge,data) {
  check(nonce(challenge));
  return {data,sig:b64(sign(null,signed(challenge,data),state.key))};
}
function authenticate(pub,challenge,msg) {
  check(typeof msg.sig==="string" && msg.sig.length===86 &&
    verify(null,signed(challenge,msg.data),pub,Buffer.from(msg.sig,"base64url")),"Peer authentication failed");
}

// The candidate must belong to the peer opening this connection. Test only
// the two advertised ports and require knowledge of an unpredictable token.
async function witness(kind,peer,ip,ask) {
  if(!ask || !peer.r[kind]) return false;
  const {host,port}=endpoint(peer.r[kind]);
  if(host!==ip || !nonce(ask.id)) return false;
  const token=kind==="udp"?await udpProbe(host+":"+port,ask.id):
    (await request(peer.r.tcp,peer.r.certificate,{probe:ask.id})).token;
  return nonce(token)?token:false;
}

export class Mesh extends EventEmitter {
  constructor(config,state,zk) {
    super();
    this.c=config;
    this.dir=new Directory(config,state,zk);
    this.net=new Network(config);
    this.mapper=new Mapper(config,this.net);
    this.net.exchange=(...args)=>this.receive(...args);
    this.net.on("lost",()=>this.reset());
    this.candidates={};
    this.verified={};
    this.failures={udp:0,tcp:0};
    this.checked={udp:0,tcp:0};
    this.recoveries=0;
    this.missed=0;
    this.backoff=1;
    this.cursor=0;
    this.inbound=0;
    this.generation=0;
    this.allocation="";
    this.state="starting";
    this.nextVerify=0;
    this.nextSync=0;
    this.syncStats={sent:0,received:0,incremental:0};
    this.links=new Map();
    this.pool=new RelayPool(this);
    if(config.reconnect) this.follower=new Follower(this);
    this.history=[];
  }
  async start(auto=true) {
    await this.dir.restore();
    await this.net.listen();
    try { await this.follower?.start(); }
    catch(err) {this.net.close();throw err;}
    this.auto=auto;
    if(auto) this.schedule(0);
    return this;
  }
  schedule(delay) {
    if(!this.auto || this.closed) return;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.tick().catch(err=>this.emit("warning",err.message)),delay*1000);
  }
  note(event) {
    this.history.push({at:seconds(),event});
    if(this.history.length>64) this.history.shift();
  }
  setState(name) {
    if(this.state!==name) this.note("State changed to "+name);
    this.state=name;
    this.emit("status",this.status());
  }
  status() {
    return {state:this.state,id:this.dir.s.id,mesh:this.c.mesh,privacy:this.c.privacy,
      endpoints:{...this.verified},rpc:this.verified.tcp?this.net.rpc:undefined,relay:!!this.net.child,allocation:this.allocation,
      peers:this.dir.contacts().filter(p=>!p.r.hint && (p.r.udp || p.r.tcp || p.r.allocation)).length,
      failures:{...this.failures},missed:this.missed,recoveries:this.recoveries,
      follower:this.follower?.status(),provider:this.pool.advertised(),usage:{...this.net.usage,rejected:this.net.rejected,capacity:this.c.capacity},
      sync:{...this.syncStats},history:this.history.slice(),
      divergent:!!this.mapper.divergent,clientAssist:!!this.c.clientAssist,qr:!!this.c.qr};
  }
  publish() {
    if(!this.c.advertise || this.closed) return;
    const occupancy=this.net.child?{capacity:this.c.capacity,used:this.net.usage.used}:{};
    const code=this.dir.publish({...this.pool.advertised(),...occupancy,...this.verified,rpc:this.verified.tcp?this.net.rpc:"",allocation:this.allocation,relay:!!this.net.child});
    this.emit("record",code);
    return code;
  }
  invitation() {
    check(this.c.advertise && this.c.qr,"Sharing is disabled");
    if(Object.keys(this.verified).length || this.allocation) return this.publish();
    check(this.candidates.tcp,"No contact address available");
    return this.dir.publish(this.candidates,true);
  }
  async join(code) {
    const rec=await this.dir.accept(code,true);
    this.nextVerify=0;
    this.schedule(0);
    return rec.id;
  }
  async assist(records) {
    check(this.c.clientAssist,"Client assistance is disabled");
    const added=await this.dir.merge(records);
    if(added) this.note("Received "+added+" client contacts");
    if(added) {this.nextVerify=0;this.schedule(0);}
    return this.dir.share();
  }
  async receive(msg,challenge,ip) {
    check(this.inbound<8 && !this.closed && this.c.advertise);
    this.inbound++;
    try {
      const {offer,records,reply,ask}=msg.data;
      const peer=await this.dir.validate(offer);
      authenticate(peer.pub,challenge,msg);
      check(nonce(reply) && peer.r.hint && ask && typeof ask==="object");
      await this.dir.merge(records,true);
      // A private one-hop contact can bootstrap two previously isolated
      // nodes. Never replace a signed relay-only record, UDP-only record
      // or withdrawal with the unverified TCP candidate from its sender.
      if(!this.dir.active.has(peer.id) && peer.r.tcp && endpoint(peer.r.tcp).host===ip)
        await this.dir.accept(offer,true).catch(()=>{});
      const observed={};
      await Promise.all(kinds.map(async k=>{
        observed[k]=await witness(k,peer,ip,ask[k]).catch(()=>false);
      }));
      const delta=msg.data.delta;
      const batch=delta && this.c.incremental?this.dir.delta(peer,delta.want,delta.limit):
        {records:this.dir.snapshot(peer)};
      this.syncStats.sent+=batch.records.length;
      this.syncStats.received+=records.length;
      return signature(this.dir.s,reply,{observed,...batch});
    } finally {this.inbound--;}
  }
  async exchange(peer,checkNow) {
    const ask={},reply=random();
    if(checkNow && this.c.advertise) for(const k of kinds) if(this.candidates[k]) {
      const id=random(), token=randomBytes(24);
      this.net.probes.set(id,{kind:k,value:token});
      ask[k]={id};
    }
    try {
      const offer=this.dir.publish(this.c.advertise?this.candidates:{},true);
      const since=this.dir.cursors.get(peer.id);
      let sent,count;
      const started=performance.now();
      const result=await request(peer.r.tcp,peer.r.certificate,{hello:1,incremental:this.c.incremental},
        ({challenge,limit})=>{
          const batch=limit && this.c.incremental?this.dir.delta(peer,since?.sent,limit):
            {records:this.dir.snapshot(peer)};
          sent=batch.through;
          count=batch.records.length;
          const delta=sent?{want:since?.received,limit:this.c.maxPeers}:undefined;
          return signature(this.dir.s,challenge,{offer,ask,records:batch.records,reply,delta});
        },this.c.incremental?Math.max(128,this.c.maxPeers):128);
      authenticate(peer.pub,reply,result);
      await this.dir.merge(result.data.records,true);
      if(sent && result.data.through) {
        this.dir.acknowledge(peer,result.data.through,sent);
        this.syncStats.incremental++;
      }
      this.syncStats.sent+=count;
      this.syncStats.received+=result.data.records.length;
      const elapsed=Math.round(performance.now()-started);
      const previous=this.links.get(peer.id);
      this.links.set(peer.id,{at:seconds(),latency:checkNow && previous?previous.latency:elapsed,failures:0});
      const verified={};
      for(const [kind,{id}] of Object.entries(ask)) {
        const token=this.net.probes.get(id);
        // The witness must actually return the independent listener token.
        const separate=this.c.local || endpoint(peer.r.tcp).host!==endpoint(this.candidates[kind]).host;
        verified[kind]=separate && result.data.observed[kind]===b64(token.value);
      }
      return verified;
    } finally {for(const {id} of Object.values(ask)) this.net.probes.delete(id);}
  }
  reset() {
    if(this.closed) return;
    this.generation++;
    this.recoveries++;
    this.note("Reset reachability checks");
    this.verified={};
    this.checked={udp:0,tcp:0};
    this.failures={udp:0,tcp:0};
    this.mapper.reset();
    this.net.stopRelay();
    this.nextVerify=this.nextSync=0;
    this.publish();
    this.expose(["external","auto"].includes(this.c.relay));
    this.setState(this.allocation?"relayed":"recovering");
    this.schedule(this.backoff);
    this.backoff=Math.min(this.backoff*2,60);
  }
  get exposure() {return this.pool.child;}
  expose(enable) { this.pool.reconcile(enable); }
  async tick() {
    if(this.closed) return;
    if(this.busy) { this.schedule(1);return; }
    this.busy=true;
    const generation=this.generation;
    try {
      const now=seconds(), c=this.c;
      const next=await this.mapper.candidates();
      if(this.closed || generation!==this.generation) return;
      let changed=false;
      for(const k of kinds) {
        if(next[k] && next[k]!==this.candidates[k]) {
          changed=true;
          delete this.verified[k];
          this.checked[k]=this.failures[k]=0;
        }
      }
      this.candidates=next;
      if(changed) {
        this.nextVerify=this.nextSync=0;
        if(this.net.child && ![next.udp,next.tcp].includes(this.net.address)) this.net.stopRelay();
        this.publish();
      }
      const probe=now>=this.nextVerify || this.missed>0;
      const sync=probe || now>=this.nextSync;
      const results=[];
      if(sync) {
        const peers=await this.dir.dialable();
        if(peers.length) {
          const selected=Array.from({length:Math.min(3,peers.length)},()=>peers[this.cursor++%peers.length]);
          await Promise.all(selected.map(async p=>{
            try {results.push(await this.exchange(p,probe));} catch {
              const last=this.links.get(p.id);
              this.links.set(p.id,{...last,failures:(last?.failures||0)+1});
            }
          }));
        }
        if(this.closed || generation!==this.generation) return;
        this.nextSync=now+c.tcpHeartbeat;
        if(probe) this.nextVerify=now+c.verify;
        this.missed=results.length?0:this.missed+1;
      }
      let lost=false;
      for(const k of kinds) {
        if(!next[k] && !this.verified[k]) continue;
        if(probe && next[k] && results.some(o=>o[k]===true)) {
          this.verified[k]=next[k];
          this.checked[k]=now;
          this.failures[k]=0;
        } else if(probe || !next[k]) {
          this.failures[k]++;
          this.nextVerify=0;
        }
        if(this.failures[k]>=c.threshold || (this.verified[k] && now-this.checked[k]>=c.ttl)) {
          if(this.verified[k]) lost=true;
          delete this.verified[k];
          this.mapper.reset();
          this.nextVerify=0;
        }
      }
      if(lost) this.recoveries++;
      if(!results.length && sync && this.missed>=c.threshold) return this.reset();
      const online=Object.keys(this.verified).length>0;
      if(online && ["serve","auto"].includes(c.relay) && c.relayEnv.GRPC_DC_RELAY_SECRET)
        await this.net.relay(this.verified.udp || this.verified.tcp);
      else this.net.stopRelay();
      if(this.closed || generation!==this.generation) return;
      this.net.pollUsage();
      this.expose(c.relay==="external" || c.relay==="auto" && !this.verified.udp);
      if(online) this.backoff=1;
      this.publish();
      this.setState(online?"online":this.allocation?"relayed":this.missed?"orphaned":"discovering");
    } catch(err) {
      if(!this.closed) this.reset();
      throw err;
    } finally {
      this.busy=false;
      if(generation===this.generation) this.schedule(Math.min(this.c.heartbeat,this.c.tcpHeartbeat,this.c.verify));
    }
  }
  async close() {
    if(this.closed) return;
    this.follower?.close();
    this.expose(false);
    this.net.stopRelay();
    this.verified={};
    this.publish();
    this.closed=true;
    clearTimeout(this.timer);
    await this.mapper.close();
    this.net.close();
  }
}
