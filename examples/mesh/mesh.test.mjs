import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import dgram from "node:dgram";
import {fileURLToPath} from "node:url";
import {openMesh,configuration} from "./config.mjs";
import {inspect,createState,Directory,seconds} from "./directory.mjs";
import {bindingSuccess,StunMessage} from "../../webrtc/js/stun.js";
import {mapPort} from "./mapping.mjs";
import {runtimes} from "./policy.mjs";
const binary=process.env.MESH_BINARY || fileURLToPath(new URL("../../webrtc/rust/target/debug/dc-relay",import.meta.url));
const secret=randomBytes(32).toString("hex");
const dirs=[];
test.after(()=>{for(const dir of dirs) rmSync(dir,{recursive:true,force:true});});
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),"mesh-"));
  dirs.push(dir);
  return dir;
}
const env=(t,values={})=>({
  GRPC_DC_RELAY_SECRET:secret,
  ...Object.fromEntries(Object.entries({ENABLED:1,PORT:0,STATE:temp(t),ADVERTISE:1,
    CLIENT_ASSIST:1,QR:1,BINARY:binary,...values}).map(([k,v])=>["GRPC_DC_MESH_"+k,v]))
});
async function start(t,values) {
  const node=await openMesh(configuration(env(t,values)),false);
  t.after(()=>node.close());
  await node.tick();
  return node;
}
async function pair(a,b) {
  await a.join(b.invitation());
  await b.join(a.invitation());
  await a.tick();
  await b.tick();
  assert.equal(a.state,"online");
  assert.equal(b.state,"online");
}
async function udp(t,handler) {
  const s=dgram.createSocket("udp4");
  s.bind(0,"127.0.0.1");
  await once(s,"listening");
  s.on("message",(data,p)=>handler(data,p,s));
  t.after(()=>s.close());
  return "127.0.0.1:"+s.address().port;
}
test("opt-in policy and private membership, expiry, corruption, replay after restart",async t=>{
  assert.equal(runtimes.length,16);
  assert.throws(()=>configuration({}));
  assert.throws(()=>configuration(env(t,{ID:".."})));
  assert.throws(()=>configuration(env(t,{BIND:"0.0.0.0"})));
  assert.throws(()=>configuration(env(t,{TTL:15})));
  const a=await start(t,{PRIVACY:"private",SECRET:secret});
  const b=await start(t,{PRIVACY:"private",SECRET:secret});
  const other=await start(t,{PRIVACY:"private",SECRET:"x".repeat(32)});
  const hint=a.invitation();
  assert.throws(()=>inspect(hint,"other",true));
  assert.throws(()=>inspect(hint,"local",true,seconds()+500));
  await assert.rejects(other.join(hint));
  await assert.rejects(b.join(hint.slice(0,-6)+"AAAAAA"));
  await b.join(hint);
  const old=a.dir.publish({tcp:a.candidates.tcp});
  const withdrawn=a.dir.publish();
  assert.equal(await b.dir.merge([old,withdrawn,old]),2);
  const restart=new Directory(b.c,createState(b.c.dir,b.c.mesh));
  await restart.restore();
  await assert.rejects(restart.accept(old),/Stale/);
  assert.equal(restart.share()[0],withdrawn);
});
test("restart with an older pinned seed preserves newer contacts and rejects expired introductions",async t=>{
  const a=await start(t), b=await start(t);
  const seed=a.invitation();
  await b.join(seed);
  const newer=a.invitation();
  await b.join(newer);
  await b.close();
  const seeds=join(b.c.dir,"seeds");
  writeFileSync(seeds,seed);
  const restarted=await openMesh({...b.c,seeds},false);
  t.after(()=>restarted.close());
  assert.equal(restarted.dir.active.get(a.dir.s.id).code,newer);
  const c=await start(t);
  const expired=c.dir.publish(c.candidates,true,seconds()-500);
  await assert.rejects(restarted.dir.bootstrap(expired),/Expired/);
});
test("same socket STUN, mapping change, stale withdrawal and independent TCP witness",async t=>{
  let observed,changed=false;
  const addr=await udp(t,(data,p,s)=>{
    observed=p.port;
    const mapped={address:p.address,port:changed?1:p.port};
    s.send(bindingSuccess(StunMessage.decode(data),mapped),p.port,p.address);
  });
  const a=await start(t,{STUN:addr,DISCOVERY:"stun"});
  const b=await start(t);
  assert.equal(observed,a.net.port);
  assert.equal(a.verified.udp,undefined);
  await pair(a,b);
  const old=a.invitation();
  assert.equal(a.verified.udp,a.verified.tcp);
  changed=true;
  await a.tick();
  assert.equal(a.verified.udp,undefined);
  assert.ok(a.verified.tcp);
  const updated=a.invitation();
  await b.dir.merge([updated,old]);
  assert.equal(b.dir.active.get(a.dir.s.id).r.udp,"");
  changed=false;
  await a.tick();
  assert.ok(a.verified.udp);
});
test("three missed heartbeats withdraw, then a client carries a trusted live peer",async t=>{
  const opts={PRIVACY:"private",SECRET:secret};
  const a=await start(t,opts), b=await start(t,opts), c=await start(t,opts), d=await start(t,opts);
  await pair(a,b);
  await pair(c,d);
  const assist=await c.assist([]);
  const prior=b.net.exchange;
  b.net.exchange=async()=>{throw Error("router offline");};
  for(let i=1;i<=3;i++) {
    a.nextSync=0;
    await a.tick();
    if(i<3) assert.ok(a.verified.udp);
  }
  assert.equal(a.state,"recovering");
  assert.deepEqual(a.verified,{});
  assert.equal(a.recoveries,1);
  assert.ok((await a.assist(assist)).length);
  await a.tick();
  assert.equal(a.state,"online");
  assert.ok(a.dir.active.has(c.dir.s.id));
  b.net.exchange=prior;
});
test("PCP and NAT-PMP request independent renewable mappings and release",async t=>{
  const gateway=await udp(t,(data,p,s)=>{
    const reply=Buffer.from(data[0]===2?data:Buffer.alloc(data[1]?16:12));
    if(data[0]===2) {
      reply[1]=129;
      data.copy(reply,44,8,24);
    } else if(data[1]) {
      reply[1]=128+data[1];data.copy(reply,8,4,12);
    } else {reply[1]=128;reply.set([127,0,0,1],8);}
    s.send(reply,p.port,p.address);
  });
  for(const discovery of ["pcp","pmp"]) for(const kind of ["udp","tcp"]) {
    const nonce=randomBytes(12);
    for(const ttl of [120,240,0]) {
      const lease=await mapPort({gateway,discovery},kind,5478,nonce,ttl);
      assert.equal(lease.ttl,ttl);
      if(ttl) assert.equal(lease.addr,"127.0.0.1:5478");
    }
  }
});
for(const transport of ["tcp","tls"]) test("real paired TURN/UDP to "+transport,{timeout:25000},async t=>{
  const {Peer}=await import("../../webrtc/js/peer.js");
  const values={RELAY:"serve"};
  if(transport==="tls") {
    const path=temp(t);
    values.KEY=join(path,"server.key");
    values.CERT=join(path,"server.crt");
    execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
      "-keyout",values.KEY,"-out",values.CERT],{stdio:"ignore"});
  }
  const a=await start(t,values), b=await start(t);
  await pair(a,b);
  function creds(role) {
    const [username,password]=execFileSync(binary,["issue","echo",role,"120"],
      {env:{...process.env,GRPC_DC_RELAY_SECRET:secret},encoding:"utf8"}).trim().split("\n");
    return {username,password,address:a.verified.udp};
  }
  const first=await Peer.create({localIps:["10.11.12.13"],turnServers:[creds("listen")]});
  t.after(()=>first.close());
  const second=await Peer.create({localIps:["10.11.12.13"],turnServers:[
    {...creds("dial"),transport,insecureSkipVerify:transport==="tls"}]}); // temporary self-signed fixture
  t.after(()=>second.close());
  const offer=first.createOffer();
  assert.match(offer,/typ relay/);
  const answer=second.handleOffer(offer);
  assert.match(answer,/typ relay/);
  first.handleAnswer(answer);
  const [x,y]=await Promise.all([first.connect(),second.connect()]);
  const delivered=new Promise(done=>{ x.onchannel=dc=>dc.onmessage=e=>done(Buffer.from(e.data).toString()); });
  y.openChannel({label:"rpc"}).send(Buffer.from("relayed"));
  assert.equal(await delivered,"relayed");
});
test("optional ZK proof binds a pseudonymous key and fails for another key", {skip:!process.env.MESH_ARTIFACTS},async t=>{
  const {enroll,membership}=await import("./zk.mjs");
  const dir=temp(t),identity=join(dir,"identity"),roster=join(dir,"roster");
  writeFileSync(roster,JSON.stringify([enroll(identity),enroll(join(dir,"other"))]));
  const args={identity,roster,artifacts:resolve(process.env.MESH_ARTIFACTS)};
  t.after(async()=>{await globalThis.curve_bn128?.terminate();});
  const c=configuration(env(t,{PRIVACY:"zk",ID:"group"}));
  const a=createState(temp(t),c.mesh), b=createState(temp(t),c.mesh);
  const proof=await membership(c.mesh,a.id,args);
  const sender=new Directory(c,a,proof), receiver=new Directory(c,b,proof);
  const code=sender.publish({tcp:"127.0.0.1:3478"});
  assert.equal((await receiver.accept(code)).id,a.id);
  assert.equal(await proof.accept(b.id,proof.proof),false);
  const {default:qr}=await import("qrcode");
  assert.ok((await qr.toDataURL(code,{errorCorrectionLevel:"L"})).startsWith("data:image/png;"));
});

test("TCP STUN heartbeats keep the same outbound port and reconnect after loss",async t=>{
  const {createServer}=await import("node:net");
  const {TcpBinding}=await import("./mapping.mjs");
  const probe=createServer();
  probe.listen(0,"127.0.0.1");
  await once(probe,"listening");
  const port=probe.address().port;
  await new Promise(done=>probe.close(done));
  let last,accepted=0;
  const server=createServer(s=>{
    last=s;
    accepted++;
    s.on("data",data=>s.write(bindingSuccess(StunMessage.decode(data),{address:s.remoteAddress,port:s.remotePort})));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const hb=new TcpBinding("127.0.0.1:"+server.address().port,"127.0.0.1",port);
  t.after(()=>{hb.close();server.close();});
  assert.equal(await hb.refresh(),"127.0.0.1:"+port);
  assert.equal(await hb.refresh(),"127.0.0.1:"+port);
  assert.equal(accepted,1);
  const closed=once(hb.socket,"close");
  last.destroy();
  await closed;
  assert.equal(await hb.refresh(),"127.0.0.1:"+port);
  assert.equal(accepted,2);
});

test("rebinding NAT forwards the fresh UDP validation through a new external port",async t=>{
  let inside;
  const proxy=()=>udp(t,(data,p,s)=>{
    if(p.port===inside) {
      if(s.returnPort) s.send(data,s.returnPort,p.address);
    } else {
      s.returnPort=p.port;
      s.send(data,inside,p.address);
    }
  });
  let mapping=await proxy();
  const stun=await udp(t,(data,p,s)=>{
    inside=p.port;
    s.send(bindingSuccess(StunMessage.decode(data),{address:p.address,port:+mapping.split(":")[1]}),inside,p.address);
  });
  const a=await start(t,{STUN:stun});
  const b=await start(t);
  await pair(a,b);
  assert.equal(a.verified.udp,mapping);
  assert.notEqual(mapping,a.verified.tcp);
  const previous=a.invitation();
  mapping=await proxy();
  await a.tick();
  assert.equal(a.verified.udp,mapping);
  await b.assist([a.invitation(),previous]);
  assert.equal(b.dir.active.get(a.dir.s.id).r.udp,mapping);
});

test("failed relay worker withdraws its advertisement and restarts with a fresh witness",async t=>{
  const a=await start(t,{RELAY:"serve"}),b=await start(t);
  await pair(a,b);
  const old=a.net.child;
  const exited=once(old,"exit");
  old.kill();
  await exited;
  assert.equal(a.state,"recovering");
  assert.equal(inspect(a.dir.latest,"local",true).r.relay,false);
  await a.tick();
  assert.notEqual(a.net.child?.pid,old.pid);
  assert.equal(inspect(a.dir.latest,"local",true).r.relay,true);
});

test("external fallback advertises a real allocation and retires it after recovery",{timeout:15000},async t=>{
  const relay=await start(t,{RELAY:"serve"}), witness=await start(t);
  await pair(relay,witness);
  const file=join(temp(t),"credentials");
  writeFileSync(file,execFileSync(binary,["issue","echo","listen","120"],
    {env:{GRPC_DC_RELAY_SECRET:secret}}),{mode:0o600});
  const target=await udp(t,()=>{});
  const opts=env(t,{RELAY:"auto",TARGET:target});
  delete opts.GRPC_DC_RELAY_SECRET;
  opts.GRPC_DC_RELAY_ADDR=relay.verified.udp;
  opts.GRPC_DC_RELAY_CREDENTIALS=file;
  const a=await openMesh(configuration(opts),false);
  t.after(()=>a.close());
  await a.tick();
  if(!a.allocation) await once(a,"status",{signal:AbortSignal.timeout(5000)});
  assert.equal(a.state,"relayed");
  assert.ok(a.allocation);
  assert.equal(inspect(a.invitation(),"local",true).r.allocation,a.allocation);
  await pair(a,witness);
  assert.equal(a.exposure,null);
  assert.equal(inspect(a.invitation(),"local",true).r.allocation,"");
});

test("one seed connection learns every page of transitive gossip and withdrawals",async t=>{
  const opts={PRIVACY:"private",SECRET:secret};
  const hub=await start(t,opts), seed=await start(t,opts), newcomer=await start(t,opts);
  await pair(hub,seed);
  const leaves=[];
  for(let i=0;i<34;i++) {
    const leaf=await start(t,opts);
    await leaf.join(hub.invitation());
    await leaf.tick();
    assert.ok(leaf.verified.tcp);
    await hub.dir.merge([leaf.invitation()]);
    leaves.push(leaf);
  }
  // The seed pulls transitive records from the hub, then the new node
  // pulls them from the seed. No fanout to leaves is needed for discovery.
  const upstream=seed.dir.active.get(hub.dir.s.id);
  await seed.exchange(upstream,false);
  await newcomer.join(seed.invitation());
  let connections=0;
  seed.net.tcp.on("connection",()=>connections++);
  const bootstrap=newcomer.dir.active.get(seed.dir.s.id);
  await newcomer.exchange(bootstrap,false);
  assert.equal(connections,1);
  assert.equal(newcomer.status().peers,leaves.length+2);
  const downstream=await start(t,opts);
  await newcomer.join(downstream.invitation());
  await newcomer.exchange(newcomer.dir.active.get(downstream.dir.s.id),false);
  for(const leaf of leaves) {
    const id=leaf.dir.s.id;
    assert.equal(downstream.dir.active.get(id).r.tcp,leaf.verified.tcp);
  }
  const last=leaves.at(-1), old=last.invitation();
  await hub.dir.merge([last.dir.publish(),old]);
  await seed.exchange(upstream,false);
  await newcomer.exchange(bootstrap,false);
  assert.equal(newcomer.dir.active.get(last.dir.s.id).r.tcp,"");
  assert.equal(newcomer.status().peers,leaves.length+1);
  // Reorder two signed pages after signing. No prefix may be committed.
  await seed.dir.merge([last.invitation()]);
  const receive=seed.net.exchange;
  seed.net.exchange=async(...args)=>{
    const response=await receive(...args);
    const records=response.data.records;
    [records[1],records[17]]=[records[17],records[1]];
    return response;
  };
  await assert.rejects(newcomer.exchange(bootstrap,false),/authentication failed/);
  assert.equal(newcomer.dir.active.get(last.dir.s.id).r.tcp,"");
  await assert.rejects(newcomer.assist(hub.dir.snapshot(bootstrap)),/Excessive/);
});

test("unapproved invite referrals never enter the dial list or gossip",async t=>{
  const a=await start(t), b=await start(t), c=await start(t);
  await pair(a,b);
  await pair(b,c);
  await b.join(c.invitation());
  await a.exchange(a.dir.active.get(b.dir.s.id),false);
  assert.equal(a.dir.referrals()[0].id,c.dir.s.id);
  assert.deepEqual((await a.dir.dialable()).map(x=>x.id),[b.dir.s.id]);
  assert.ok(!a.dir.share().includes(c.dir.latest));
  await a.dir.merge([c.dir.publish()],true);
  assert.deepEqual(a.dir.referrals(),[]);
  await a.dir.merge([c.invitation()],true);
  await a.join(a.dir.referrals()[0].code);
  assert.deepEqual(a.dir.referrals(),[]);
  assert.equal((await a.dir.dialable()).length,2);
});

test("a silent TCP probe does not time out gossip or hide a UDP-only record",async t=>{
  const {createServer}=await import("node:net");
  let probes=0;
  const silent=createServer(s=>{probes++;s.resume();});
  silent.listen(0,"127.0.0.1");
  await once(silent,"listening");
  t.after(()=>silent.close());
  const opts={PRIVACY:"private",SECRET:secret};
  const seed=await start(t,opts);
  const node=await start(t,{...opts,TCP:"127.0.0.1:"+silent.address().port});
  await node.join(seed.invitation());
  await node.tick();
  assert.equal(probes,1);
  assert.equal(node.missed,0);
  assert.deepEqual(node.verified,{udp:node.candidates.udp});
  const [peer]=await node.dir.dialable();
  await node.exchange(peer,false);
  assert.ok(seed.dir.share().includes(node.dir.latest));
  node.reset();
  await node.exchange(peer,false);
  assert.ok(seed.dir.share().includes(node.dir.latest));
  assert.equal(seed.dir.active.get(node.dir.s.id).r.udp,"");
});

test("incremental gossip crosses 128 peers, skips unchanged records and propagates withdrawals",async t=>{
  const opts={PRIVACY:"private",SECRET:secret,MAX_PEERS:512};
  const seed=await start(t,opts), reader=await start(t,opts);
  const entries=[];
  let last;
  for(let i=0;i<300;i++) {
    last=new Directory(seed.c,createState(temp(t),seed.c.mesh));
    entries.push(last.publish({tcp:"127.0.0.1:"+(20000+i)}));
  }
  assert.equal(await seed.dir.merge(entries,true),300);
  await reader.join(seed.invitation());
  const [first]=await reader.dir.dialable();
  let connections=0;
  seed.net.tcp.on("connection",()=>connections++);
  await reader.exchange(first,false);
  assert.equal(connections,1);
  assert.equal(reader.status().peers,300);
  const total=reader.syncStats.received;
  await reader.exchange(first,false);
  assert.equal(reader.syncStats.received,total);
  await seed.dir.merge([last.publish()]);
  await reader.exchange(first,false);
  assert.equal(reader.syncStats.received,total+1);
  assert.equal(reader.status().peers,299);
  assert.equal(reader.syncStats.incremental,3);
  const restored=new Directory(seed.c,createState(seed.c.dir,seed.c.mesh));
  await restored.restore();
  seed.dir=restored;
  await reader.exchange(first,false);
  assert.equal(reader.syncStats.received,total+301);
  assert.equal(reader.status().peers,299);
});

test("a peer sync rate limit rejects excess exchanges without committing records",async t=>{
  const opts={PRIVACY:"private",SECRET:secret,SYNC_LIMIT:1};
  const a=await start(t,opts),b=await start(t,opts);
  await a.join(b.invitation());
  const [peer]=await a.dir.dialable();
  await a.exchange(peer,false);
  await assert.rejects(a.exchange(peer,false));
  assert.equal(b.net.rejected,1);
});

test("one saved seed QR bootstraps the mesh and an alternate survives loss of the seed",async t=>{
  const {qr}=await import("./invite-media.mjs");
  const opts={PRIVACY:"private",SECRET:secret};
  const seed=await start(t,opts),alternate=await start(t,opts);
  await pair(seed,alternate);
  await seed.dir.merge([alternate.invitation()]);
  const path=join(temp(t),"seed.png");
  writeFileSync(path,await qr.toBuffer(seed.invitation()));
  const fresh=await openMesh(configuration(env(t,{...opts,SEEDS:path})),false);
  t.after(()=>fresh.close());
  let connections=0;
  seed.net.tcp.on("connection",()=>connections++);
  await fresh.tick();
  assert.equal(connections,1);
  assert.ok(fresh.dir.active.has(alternate.dir.s.id));
  await seed.close();
  fresh.nextVerify=0;
  await fresh.tick();
  assert.ok(fresh.links.get(alternate.dir.s.id)?.at);
  assert.equal(fresh.state,"online");
  writeFileSync(path,await qr.toBuffer("grpc-dc://dial/1/invalid"));
  await assert.rejects(openMesh(configuration(env(t,{...opts,SEEDS:path})),false));
});
