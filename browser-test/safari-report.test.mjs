import test from "node:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {summarize,summarizeLoopback,verify} from "../scripts/safari-report.mjs";

function fixture(targets=["iOS 18.5","iOS 27.3"]) {
  const invitations=targets.flatMap(target=>Array.from({length:24},(_,i)=>({
    target,scenario:i<20?"direct":["fallback","connect","nat","connect-dcs1"][i-20],round:i+1,rounds:20,
    attempts:i===20?4:2,setupMs:20-i+10,recoveryMs:100+i,elapsedMs:50,
    image:true,first:true,direct:true,reconnected:true,stopped:true,lanPorts:{reuse:"none"},
    ...(i===23?{dcs1:Array.from({length:2},()=>({headers:5,requests:7,responses:7}))}:{}),
    dropped6:42,denied:2,spans:8,tracedModes:[4,4],primed:true,translated:true,dropped:30,delayMs:1600
  })));
  const mesh=targets.map(target=>({target,dataChannel:true,carried:true,online:true,topology:true}));
  const proofs=targets.map(target=>({target,browser:"safari",wallet:true,dataChannel:true,webAuthn:true,verified:8}));
  proofs.push({pair:targets,credentials:"software",registered:2,refreshed:3,revoked:3,endorsements:1,proofs:2,replaysDenied:2,migrations:1});
  return [invitations,mesh,proofs];
}

test("require 20 ordered direct sessions per runtime and keep fault timings separate",()=>{
  const [a,b]=summarize(...fixture());
  assert.deepEqual(a.setup,{p50:20.5,p95:29});
  assert.deepEqual(b.recovery,{p50:109.5,p95:118});
  assert.equal(a.reuse.none,20);
  assert.equal(a.ipv6,false);
  assert.equal(a.dcs1Spans,8);
});

test("fail on stale, incomplete or unverified evidence",()=>{
  assert.throws(()=>verify("a".repeat(40)+".12345678","b".repeat(40)),/Stale/);
  for(const change of [
    a=>a.pop(),a=>a[1]=a[0],a=>a[0].setupMs=NaN,a=>a[4].attempts++,
    a=>a[20].dropped6=0,a=>a[21].denied=0,a=>a[21].spans=7,
    a=>a[22].translated=false,a=>a[22].dropped="<script>",a=>a[22].delayMs=0,
    a=>a[23].direct=false,a=>a[24].lanPorts.reuse="unknown",
    a=>a[21].dcs1=a[23].dcs1,a=>a[23].spans=7,a=>a[23].dcs1.pop(),
    a=>a[23].dcs1[0].headers=4,a=>a[23].dcs1[1].requests=6,a=>a[23].dcs1[1].responses=6,
    (_,m)=>m[1].online=false,(_,m,p)=>p[2].revoked=0,(_,m,p)=>p[0].browser="chrome"
  ]) {
    const args=fixture();
    change(...args);
    assert.throws(()=>summarize(...args));
  }
});

test("older protobuf-only runs remain visible in history but cannot authorize a release",()=>{
  const args=fixture();
  args[0]=args[0].filter(r=>r.scenario!=="connect-dcs1");
  assert.throws(()=>summarize(...args));
  const [first]=summarize(...args,{history:true});
  assert.ok(!("dcs1Spans" in first));
});

test("retired runtimes only qualify for the history dashboard",()=>{
  const retired=["iOS 18.4","iOS 18.5"];
  const args=fixture(retired);
  assert.throws(()=>summarize(...args));
  assert.deepEqual(summarize(...args,{history:true}).map(r=>r.target),retired);
  args[0].pop();
  assert.throws(()=>summarize(...args,{history:true}));
});

test("keep one-way IPv6 and discovery overlap separate from a successful RPC",()=>{
  const args=fixture();
  for(const row of args[0])Object.assign(row.lanPorts,{discovery:[2,2],discoveryShared:1});
  Object.assign(args[0][0],{native6:{toServer:12,toMac:0,sentEach:12,returnRoute:{viaGateway:true}},
    ipv6Evidence:{authenticated:8},v6:{responses:0,opened:false}});
  const [first]=summarize(...args);
  assert.equal(first.ipv6,false);
  assert.equal(first.reuse.none,20);
  assert.deepEqual(first.network,{sharedDiscovery:20,toServer:12,toMac:0,sent:12,gateway:true,authenticated:8,responses:0});
  args[0][1].lanPorts.discoveryShared=3;
  assert.throws(()=>summarize(...args));
});

function loopbackSamples() {
  return ["iOS 18.5","iOS 27.3"].flatMap(target=>
    ["direct","connect","connect-dcs1"].map((scenario,i)=>({
      target,scenario,round:i+1,rounds:3,attempts:2,image:true,first:true,direct:true,
      reconnected:true,stopped:true,setupMs:25,recoveryMs:51,elapsedMs:40,
      loopback6:{authenticated:6,dtls:8,local:true},
      ...(i?{spans:8,denied:2,tracedModes:[4,4]}:{}),
      ...(i===2?{dcs1:[0,1].map(()=>({headers:5,requests:7,responses:7}))}:{})
    })));
}

test("IPv6 loopback requires both runtime transcripts independently of the LAN",()=>{
  const results=summarizeLoopback(loopbackSamples());
  assert.deepEqual(results.map(r=>[r.sessions,r.spans]),[[3,16],[3,16]]);
  for(const change of [
    a=>a.pop(),a=>a[0].target=a[3].target,a=>a[5].round=1,a=>a[0].scenario="connect",
    a=>a[0].loopback6.local=false,a=>a[1].loopback6.authenticated=0,a=>a[4].loopback6.dtls="8",
    a=>a[2].reconnected="false",a=>a[0].lanPorts={},a=>a[3].attempts=3,a=>a[1].denied=0,
    a=>a[4].spans--,a=>a[5].dcs1[1].headers--
  ]) {
    const a=loopbackSamples(); change(a);
    assert.throws(()=>summarizeLoopback(a));
  }
  const lan=fixture();
  lan[0][0].loopback6=loopbackSamples()[0].loopback6;
  assert.throws(()=>summarize(...lan),/Loopback/);
});

test("standalone loopback cannot satisfy the full Safari gate and a combined run rechecks raw data",t=>{
  const commit="a".repeat(40);
  const dir=mkdtempSync(join(tmpdir(),commit+"."));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const write=(name,records)=>writeFileSync(join(dir,name+"-results.jsonl"),records.map(r=>JSON.stringify(r)).join("\n"));
  const records=loopbackSamples();
  write("loopback",records);
  assert.throws(()=>verify(dir,commit));
  const all=fixture();
  for(const [index,name] of ["invitation","mesh","mobile"].entries()) write(name,all[index]);
  const runtimes=summarize(...all);
  for(const row of runtimes) row.loopback6={sessions:3,spans:16};
  writeFileSync(join(dir,"safari.exit"),"0");
  writeFileSync(join(dir,"safari.json"),JSON.stringify({commit,runtimes}));
  assert.deepEqual(verify(dir,commit),runtimes);
  records[5].spans--;
  write("loopback",records);
  assert.throws(()=>verify(dir,commit),/trace/);
});
