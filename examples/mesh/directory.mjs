import {randomBytes,createHash,createHmac,createPrivateKey,createPublicKey,generateKeyPairSync,sign,verify,timingSafeEqual} from "node:crypto";
import {readFileSync,mkdirSync,writeFileSync,renameSync} from "node:fs";
import {join} from "node:path";
import {isIPv4} from "node:net";
import {Advertisement,Invitation} from "./mesh_pb.js";

export const peerLimit=128, pageSize=16;
export const prefix="grpc-dc://join/";
export const hash=bytes=>createHash("sha256").update(bytes).digest();
export const b64=bytes=>Buffer.from(bytes).toString("base64url");
export const seconds=()=>Math.floor(Date.now()/1000);
export function check(ok,reason="Invalid mesh record") { if (!ok) throw Error(reason); }
export function endpoint(value) {
  const [host,num,...rest]=String(value).split(":");
  check(!rest.length && isIPv4(host) && /^[1-9]\d{0,4}$/.test(num) && +num<=65535,"Expected IPv4:port");
  return {host,port:+num};
}
export function usable(value,local) {
  const {host}=endpoint(value);
  const [a,b,c]=host.split(".").map(Number);
  if(local) return a===127;
  return !(a===0 || a===10 || a===127 || a>=224 || (a===169&&b===254) ||
    (a===100&&b>=64&&b<128) || (a===172&&b>=16&&b<=31) ||
    (a===192&&(b===168 || b===0)) || (a===198&&(b===18 || b===19 || b===51&&c===100)) ||
    (a===203&&b===0&&c===113));
}
const domain=Buffer.from("grpc-dc/mesh/record/v1\0");
const message=body=>Buffer.concat([domain,body]);
export function inspect(code,mesh,local,now=seconds()) {
  check(typeof code==="string" && code.length<=3072 && code.startsWith(prefix));
  const bytes=Buffer.from(code.slice(prefix.length),"base64url");
  check(prefix+b64(bytes)===code);
  const packet=Invitation.decode(bytes);
  const {body,signature,membership}=packet;
  check(body.length<=512 && signature.length===64 && membership.length<=1600 &&
    !packet.unknownFields.length && bytes.equals(Invitation.encode(packet)));
  const r=Advertisement.decode(body);
  check(!r.unknownFields.length && Buffer.from(body).equals(Advertisement.encode(r)));
  check(r.mesh===mesh && r.key.length===44 && (r.certificate.length===32 || local && !r.certificate.length));
  check(r.sequence>0n && r.issued<=now+15 && r.expires>now && r.expires>r.issued &&
    r.expires-r.issued<=1200n,"Expired or invalid mesh record");
  for(const addr of [r.udp,r.tcp,r.allocation]) if(addr) check(usable(addr,local),"Disallowed mesh endpoint");
  check(!r.rpc || (r.tcp && !r.hint && r.certificate.length===32 &&
    ["connect","grpc-web","grpc-dc","connect-dc"].includes(r.rpc)),"Invalid RPC endpoint");
  check((!r.capacity || r.relay && r.capacity<=16000) && r.used<=r.capacity);
  check(!r.provider || r.allocation && /^[A-Za-z0-9_-]{59}$/.test(r.provider));
  check(!r.allocationServer || r.allocation && usable(r.allocationServer,local));
  check(!r.transport || r.allocation && ["udp","tls",...(local||!r.provider?["tcp"]:[])].includes(r.transport));
  const pub=createPublicKey({key:Buffer.from(r.key),type:"spki",format:"der"});
  check(pub.asymmetricKeyType==="ed25519" && verify(null,message(body),pub,signature),"Bad mesh signature");
  return {r,code,pub,id:b64(r.key),membership:Buffer.from(membership),body};
}

function issuedAt(code) {
  check(typeof code==="string" && code.length<=3072 && code.startsWith(prefix));
  const body=Invitation.decode(Buffer.from(code.slice(prefix.length),"base64url")).body;
  return Number(Advertisement.decode(body).issued);
}

export function createState(dir,mesh) {
  mkdirSync(dir,{mode:0o700,recursive:true});
  const file=join(dir,"mesh.json");
  let db;
  try { db=JSON.parse(readFileSync(file,"utf8")); }
  catch(e) {
    if(e.code!=="ENOENT") throw e;
    const pem=generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"pem"});
    db={mesh,pem,sequence:"0",pins:[],peers:{}};
    writeFileSync(file,JSON.stringify(db),{flag:"wx",mode:0o600});
  }
  check(db.mesh===mesh,"Use a separate state directory for each mesh");
  const key=createPrivateKey(db.pem);
  const pub=createPublicKey(key).export({type:"spki",format:"der"});
  const id=b64(pub);
  function save() {
    const temp=file+"."+process.pid+".tmp";
    writeFileSync(temp,JSON.stringify(db),{mode:0o600});
    renameSync(temp,file);
  }
  return {db,key,pub,id,save};
}

// Each node keeps its own order counter. A later withdrawal is a signed
// record with no addresses. Retain the high-water marks across restarts.
export class Directory {
  constructor(config,state,zk=null) {
    this.c=config;
    this.s=state;
    this.zk=zk;
    this.active=new Map();
    this.pending=new Map();
    this.limit=config.maxPeers || peerLimit;
    this.epoch=b64(randomBytes(12));
    this.revision=0;
    this.changes=new Map();
    this.cursors=new Map();
    this.latest="";
  }
  async restore() {
    for (const [id,p] of Object.entries(this.s.db.peers)) {
      try {
        const record=await this.validate(p.code);
        if (record.id===id && String(record.r.sequence)===p.seq) this.track(record);
      } catch {} // Empty or expired records retain only their replay barrier.
    }
  }
  publish(fields={},hint=false,now=seconds()) {
    const {db,key,pub,save}=this.s;
    db.sequence=String(BigInt(db.sequence)+1n);
    save();
    const body=Advertisement.encode(new Advertisement({...fields,key:pub,mesh:this.c.mesh,
      issued:now,expires:now+this.c.ttl,sequence:db.sequence,hint,certificate:this.c.certificate}));
    const signature=sign(null,message(body),key);
    const membership=this.c.privacy==="private"?this.tag(body):this.zk?.proof ?? Buffer.alloc(0);
    const code=prefix+b64(Invitation.encode(new Invitation({body,signature,membership})));
    inspect(code,this.c.mesh,this.c.local,now);
    if (!hint) {
      this.latest=code;
      this.until=now+this.c.ttl;
      this.changes.set(this.s.id,++this.revision);
    }
    return code;
  }
  tag(body) {
    return createHmac("sha256",this.c.secret).update(message(body)).digest();
  }
  async validate(code,manual=false,at=seconds()) {
    const rec=inspect(code,this.c.mesh,this.c.local,at);
    check(rec.id!==this.s.id,"Own invitation");
    if(this.c.privacy==="private") {
      check(rec.membership.length===32 && timingSafeEqual(rec.membership,this.tag(rec.body)),"Private mesh only");
    } else if (this.c.privacy==="zk") {
      check(await this.zk.accept(rec.id,rec.membership),"Membership proof required");
    } else {
      check(!rec.membership.length && (manual || this.s.db.pins.includes(rec.id)),"Peer not invited");
    }
    return rec;
  }
  async accept(code,manual=false) {
    const rec=await this.validate(code,manual);
    this.store(rec,manual);
    this.s.save();
    return rec;
  }
  store(rec,manual) {
    const {id,r,code}=rec, {db}=this.s;
    check(manual || !r.hint,"Unverified contact hint");
    const prior=db.peers[id];
    check(!prior || r.sequence>BigInt(prior.seq),"Stale mesh sequence");
    check(prior || Object.keys(db.peers).length<this.limit,"Peer limit reached");
    if(manual && !db.pins.includes(id)) db.pins.push(id);
    db.peers[id]={seq:String(r.sequence),code,seed:manual && r.tcp?code:prior?.seed};
    this.pending.delete(id);
    this.track(rec);
  }
  track(rec) {
    this.active.set(rec.id,rec);
    if(!rec.r.hint) this.changes.set(rec.id,++this.revision);
  }
  async bootstrap(code) {
    // A seed file can outlive the original invitation. Ignore an already
    // pinned record after a newer exchange, without reviving stale endpoints.
    const rec=await this.validate(code,true,issuedAt(code));
    const prior=this.s.db.peers[rec.id];
    if(prior && this.s.db.pins.includes(rec.id) && rec.r.sequence<=BigInt(prior.seq)) return;
    await this.accept(code,true);
  }
  // Stale dial hints stay local. A previously pinned endpoint may still
  // answer a fresh signed handshake after an outage. Never forward it.
  contacts() {
    const now=seconds();
    for(const [id,{r}] of this.active) if(r.expires<=now) this.active.delete(id);
    return [...this.active.values()];
  }
  async dialable() {
    const peers=new Map(this.contacts().filter(x=>x.r.tcp).map(p=>[p.id,p]));
    for(const [id,p] of Object.entries(this.s.db.peers)) {
      if(peers.has(id) || !p.seed || !this.s.db.pins.includes(id)) continue;
      try {
        // A pinned bootstrap address is never returned to clients after expiry.
        // The remote still has to sign a fresh challenge with the pinned key.
        const rec=await this.validate(p.seed,false,issuedAt(p.seed));
        if(rec.id===id && rec.r.tcp) peers.set(id,rec);
      } catch {}
    }
    return [...peers.values()];
  }
  referrals() {
    const now=seconds();
    for(const [id,{r}] of this.pending) if(r.expires<=now) this.pending.delete(id);
    return [...this.pending.values()].filter(({r})=>r.udp || r.tcp || r.allocation);
  }
  share(limit=pageSize,except) {
    const out=this.contacts().filter(x=>!x.r.hint && x.id!==except).sort((a,b)=>Number(b.r.issued-a.r.issued)).map(x=>x.code);
    if(this.latest && this.until>seconds())
      out.unshift(this.latest);
    return out.slice(0,limit);
  }
  snapshot(peer) {
    return this.c.advertise?this.share(peerLimit,peer.id):[];
  }
  // Keep only the most recent revision per publisher. A restart changes
  // the epoch, forcing a fresh snapshot even if both counters coincide.
  delta(peer,cursor,limit) {
    check(Number.isInteger(limit) && limit>=16 && limit<=2048);
    const since=cursor?.epoch===this.epoch && Number.isSafeInteger(cursor.n) &&
      cursor.n>=0 && cursor.n<=this.revision?cursor.n:0;
    const rows=[];
    if(this.c.advertise) {
      for(const x of this.contacts()) {
        const n=this.changes.get(x.id);
        if(!x.r.hint && x.id!==peer.id && n>since) rows.push([n,x.code]);
      }
      const own=this.changes.get(this.s.id);
      if(own>since && this.until>seconds()) rows.push([own,this.latest]);
    }
    rows.sort((a,b)=>a[0]-b[0]);
    const n=rows.length>limit?rows[limit-1][0]:this.revision;
    return {records:rows.slice(0,limit).map(row=>row[1]),through:{epoch:this.epoch,n}};
  }
  acknowledge(peer,received,sent) {
    check(received && typeof received.epoch==="string" && /^[\w-]{16}$/.test(received.epoch) &&
      Number.isSafeInteger(received.n) && received.n>=0);
    if(this.cursors.size>=this.limit && !this.cursors.has(peer.id))
      this.cursors.delete(this.cursors.keys().next().value);
    this.cursors.set(peer.id,{received,sent});
  }
  async merge(records,gossip=false) {
    check(Array.isArray(records) && records.length<=(gossip?Math.max(this.limit,peerLimit):pageSize),"Excessive mesh batch");
    let added=0;
    const review=gossip && this.c.privacy==="invite";
    if(review) this.referrals();
    for(const code of records) {
      try {
        const rec=await this.validate(code,review);
        if(rec.r.hint) continue;
        if(review && !this.s.db.pins.includes(rec.id)) {
          // A trusted peer can suggest a key but cannot pin it for us.
          const old=this.pending.get(rec.id);
          if(old?old.r.sequence<rec.r.sequence:this.pending.size<this.limit)
            this.pending.set(rec.id,rec);
          continue;
        }
        this.store(rec,false);
        added++;
      } catch {} // Reject each malformed, expired or stale entry independently.
    }
    if(added) this.s.save();
    return added;
  }
}
