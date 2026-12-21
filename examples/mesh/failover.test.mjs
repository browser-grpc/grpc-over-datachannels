import test from "node:test";
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createInterface} from "node:readline";
import {setTimeout as sleep} from "node:timers/promises";
import net from "node:net";
import {configuration,openMesh} from "./config.mjs";
import {rank} from "./providers.mjs";
const bin=fileURLToPath(new URL("../../webrtc/rust/target/debug",import.meta.url));
const binary=join(bin,"dc-relay"), sidecar=join(bin,"examples/direct_sidecar");
const key=()=>randomBytes(32).toString("hex");
async function until(fn,label,ms=15000) {
  const end=Date.now()+ms;
  while(!fn()) {
    if(Date.now()>end) throw Error("Timeout waiting for "+label);
    await sleep(40);
  }
}
async function listener(handler) {
  const server=net.createServer(handler);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return server;
}
const addr=s=>"127.0.0.1:"+s.address().port;
async function echo(port,text) {
  const frame=Buffer.alloc(4+Buffer.byteLength(text));
  frame.writeUInt32BE(frame.length-4);
  frame.write(text,4);
  const socket=net.connect(port,"127.0.0.1");
  socket.setTimeout(5000,()=>socket.destroy(Error("Echo stalled")));
  try {
    socket.write(frame);
    let data=Buffer.alloc(0);
    for await(const chunk of socket) {
      data=Buffer.concat([data,chunk]);
      if(data.length>=frame.length) break;
    }
    assert.deepEqual(data,frame);
  } finally {socket.destroy();}
}

test("trusted providers, UDP loss, verified TLS fallback, fresh Direct dials and failover",{timeout:360000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),"mesh-route-"));
  const nodes=[],children=[],servers=[];
  t.after(async()=>{
    for(const n of nodes.reverse()) await n.close();
    for(const p of children) p.kill();
    for(const s of servers) s.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const group=key();
  async function start(name,extra={},issuer) {
    const values={ENABLED:1,ADVERTISE:1,QR:1,BINARY:binary,SIDECAR:sidecar,PRIVACY:"private",
      SECRET:group,PORT:0,STATE:join(dir,name),...extra};
    const env=Object.fromEntries(Object.entries(values).map(([k,v])=>["GRPC_DC_MESH_"+k,v]));
    if(issuer) Object.assign(env,{GRPC_DC_RELAY_SECRET:issuer,GRPC_DC_RELAY_LIFETIME:"8",GRPC_DC_RELAY_SCOPES:"echo"});
    const node=await openMesh(configuration(env),false);
    nodes.push(node);
    return node;
  }
  const witness=await start("witness");
  await witness.tick();
  const profiles=[];
  async function provider(name,tls) {
    const issuer=key(),cert=join(dir,name+".crt"),pem=join(dir,name+".key");
    if(tls) execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost",
      "-keyout",pem,"-out",cert],{stdio:"ignore"});
    const n=await start(name,{RELAY:"serve",CAPACITY:12,...(tls?{CERT:cert,KEY:pem}:{})},issuer);
    await n.join(witness.invitation());
    await n.tick();
    assert.ok(n.net.child);
    const profile={id:n.dir.s.id,...(tls?{name:"localhost",ca:cert}:{})};
    for(const role of ["listen","dial"]) {
      profile[role]=join(dir,name+"-"+role);
      writeFileSync(profile[role],execFileSync(binary,["issue","echo",role,"600"],
        {env:{GRPC_DC_RELAY_SECRET:issuer}}),{mode:0o600});
    }
    profiles.push(profile);
    // Simulate a firewall silently dropping TURN over UDP. Mesh probes
    // and the real stream listener remain available.
    const feed=n.net.feed.bind(n.net);
    n.net.feed=(kind,...args)=>{if(kind) feed(kind,...args);};
    return n;
  }
  const one=await provider("one",true), two=await provider("two",false);
  const providers=join(dir,"providers");
  writeFileSync(providers,JSON.stringify(profiles));
  const app=await listener(s=>{s.on("error",()=>s.destroy());s.pipe(s);});
  servers.push(app);
  const direct=spawn(sidecar,["listen","--tcp",addr(app),"--udp","127.0.0.1:0"]);
  children.push(direct);
  const [line]=await once(createInterface({input:direct.stdout}),"line");
  const multiaddr=line.split(" ")[1];
  const target="127.0.0.1:"+multiaddr.split("/")[4];
  const server=await start("server",{POOL:1,PROVIDERS:providers,RELAY:"external",TARGET:target,TRANSPORT:"auto"});
  const codes=[one.invitation(),two.invitation()];
  await server.dir.merge(codes);
  server.links.set(one.dir.s.id,{latency:3,failures:0});
  server.links.set(two.dir.s.id,{latency:160,failures:0});
  assert.equal(rank(server)[0].profile.id,profiles[0].id);
  const full=one.dir.publish({...one.verified,relay:true,capacity:12,used:12});
  await server.dir.merge([full]);
  assert.equal(rank(server)[0].profile.id,profiles[1].id);
  await server.dir.merge([one.invitation()]);
  server.expose(true);
  await until(()=>server.allocation,"initial lease");
  assert.equal(server.pool.route.transport,"tls");
  assert.equal(server.pool.route.profile.id,profiles[0].id);
  const reserved=await listener();
  const port=reserved.address().port;
  await new Promise(resolve=>reserved.close(resolve));
  const client=await start("client",{RECONNECT:1,PROVIDERS:providers,FOLLOW:server.dir.s.id,
    MULTIADDR:multiaddr,DIAL:"127.0.0.1:"+port,TRANSPORT:"auto"});
  await client.dir.merge([one.invitation(),two.invitation(),server.invitation()]);
  await until(()=>client.follower.state==="ready","initial Direct channel");
  await echo(port,"first");
  one.net.pollUsage();
  await until(()=>one.net.usage.used>0,"reported occupancy");
  console.log("Verified TLS exposure, authenticated Direct channel and capacity report OK");
  const rounds=Number(process.env.MESH_FAULT_ROUNDS||1);
  assert.ok(Number.isSafeInteger(rounds) && rounds>=1 && rounds<=20);
  for(let i=0;i<rounds;i++) {
    const previous=i%2?two:one, next=i%2?one:two;
    const count=client.follower.connections;
    const old=server.invitation();
    if(i%4===0) {
      // Abrupt outage. The provider cannot send a signed withdrawal.
      previous.net.stopRelay();
    } else {
      previous.reset();
      await server.dir.merge([previous.dir.latest]);
      server.expose(true);
    }
    await until(()=>server.allocation && server.pool.route.profile.id===next.dir.s.id,"replacement lease",30000);
    if(i%4===0) previous.reset();
    await client.dir.merge([previous.dir.latest,next.invitation(),server.invitation(),old]);
    await until(()=>client.follower.connections>count,"replacement Direct channel");
    assert.equal(client.follower.route.profile.id,next.dir.s.id);
    await echo(port,"replacement "+i);
    console.log("Failover",i+1,i%4===0?"outage":"withdrawal","via",client.follower.route.transport,"OK");
    await previous.tick();
    await server.dir.merge([previous.invitation()]);
  }
  const invalid=server.dir.publish({provider:profiles[0].id,transport:"tls",allocationServer:"127.0.0.1:1",allocation:"127.0.0.1:2"});
  await client.dir.merge([invalid]);
  client.follower.refresh();
  assert.equal(client.follower.state,"waiting");
});
