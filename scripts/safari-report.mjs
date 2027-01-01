// Derive the gate from raw local results. Only selected counters reach HTML.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync,readFileSync,readdirSync,writeFileSync,renameSync} from "node:fs";
import {basename,join} from "node:path";
import {pathToFileURL} from "node:url";
import {requireConnection,requireConnectEvidence,safariCases,loopbackCases} from "../browser-test/invite-gate.mjs";

const versions=["18.5","27.3"];
const current=versions.map(v=>"iOS "+v);
const previous=["iOS 18.4","iOS 18.5"];
const root=".local-ci/mobile";
const read=path=>readFileSync(path,"utf8").trim();
const rows=(dir,name)=>read(join(dir,name+"-results.jsonl")).split("\n").map(line=>JSON.parse(line));
const ms=n=>Number.isSafeInteger(n) && n>=0 && n<=150000;
function latency(values) {
  assert.ok(values.every(ms),"Missing Safari timing");
  const sorted=values.toSorted((a,b)=>a-b);
  return {p50:(sorted[9]+sorted[10])/2,p95:sorted[18]};
}

// Only emit counters and flags. The host probe is independent of WebRTC.
function networkEvidence(direct) {
  const first=direct[0];
  if(!direct.some(r=>r.lanPorts.discoveryShared!==undefined)) return {}; // Older local reports.
  for(const {lanPorts:p} of direct) {
    assert.ok(p.discovery.length===2 && p.discovery.every(n=>Number.isSafeInteger(n) && n>0));
    assert.ok(Number.isSafeInteger(p.discoveryShared) && p.discoveryShared>=0 && p.discoveryShared<=Math.min(...p.discovery));
  }
  const {native6,ipv6Evidence,v6}=first;
  const count=n=>Number.isSafeInteger(n) && n>=0?n:null;
  return {network:{
    sharedDiscovery:direct.filter(r=>r.lanPorts.discoveryShared>0).length,
    toServer:count(native6?.toServer),toMac:count(native6?.toMac),sent:count(native6?.sentEach),
    ...(native6?.before?{temporaryRoute:true,beforeToMac:count(native6.before.toMac),beforeToServer:count(native6.before.toServer)}:{}),
    gateway:native6?.returnRoute?.viaGateway===true,
    authenticated:count(ipv6Evidence?.authenticated),responses:count(v6?.responses)
  }};
}

function checkSession(r) {
  requireConnection(r,{},false);
  assert.equal(r.attempts,r.scenario==="fallback"?4:2,"Unexpected retry");
  assert.ok(ms(r.setupMs) && ms(r.recoveryMs) && ms(r.elapsedMs) && r.elapsedMs>=r.setupMs);
  if(r.scenario==="connect" || r.scenario==="connect-dcs1")
    requireConnectEvidence(r,r.scenario==="connect-dcs1");
}

// Run on the Mac itself. A passing IPv6 loopback is independent of any
// physical route, STUN mapping or LAN timing in the normal Safari run.
export function summarizeLoopback(records) {
  assert.equal(records.length,current.length*loopbackCases.length,"Missing IPv6 loopback cases");
  return current.map(target=>{
    const all=records.filter(r=>r.target===target);
    assert.equal(all.length,loopbackCases.length,target);
    for(const [index,r] of all.entries()) {
      assert.equal(r.round,index+1);
      assert.equal(r.rounds,loopbackCases.length);
      assert.equal(r.scenario,loopbackCases[index]);
      checkSession(r);
      assert.equal(r.lanPorts,undefined,"Unexpected LAN probe in loopback results");
      assert.equal(r.loopback6?.local,true,"Missing local ICE probe");
      for(const key of ["authenticated","dtls"])
        assert.ok(Number.isSafeInteger(r.loopback6[key]) && r.loopback6[key]>=2,"Missing IPv6 "+key);
    }
    return {target,sessions:all.length,spans:all.filter(r=>r.scenario.startsWith("connect")).reduce((n,r)=>n+r.spans,0)};
  });
}

export function summarize(invitations,mesh,proofs,{history=false}={}) {
  const cases=history && invitations.length===46?safariCases.slice(0,3):safariCases;
  const sessions=20+cases.length;
  assert.equal(invitations.length,2*sessions,"Missing Safari scenarios");
  assert.equal(mesh.length,2);
  assert.equal(proofs.length,3);
  const paired=proofs.find(r=>r.pair);
  // Only the history view may show results for retired simulators.
  const targets=history && paired?.pair?.[0]===previous[0] ? previous : current;
  assert.deepEqual(paired?.pair,targets);
  assert.equal(paired.credentials,"software");
  for(const [key,count] of Object.entries({registered:2,refreshed:3,revoked:3,endorsements:1,proofs:2,replaysDenied:2,migrations:1}))
    assert.equal(paired[key],count,key);
  return targets.map(target=>{
    const all=invitations.filter(r=>r.target===target);
    assert.equal(all.length,sessions,target);
    const direct=all.slice(0,20);
    const [fallback,connect,nat,checked]=all.slice(20);
    for(const [i,r] of all.entries()) {
      assert.equal(r.round,i+1);
      assert.equal(r.rounds,20);
      assert.equal(r.scenario,i<20?"direct":cases[i-20]);
      checkSession(r);
      assert.equal(r.loopback6,undefined,"Loopback is not a LAN session");
      assert.ok(["none","partial","observed"].includes(r.lanPorts?.reuse),"Incomplete UDP observations");
    }
    assert.ok(fallback.dropped6>0,"No authenticated IPv6 check");
    assert.ok(nat.primed && nat.translated && Number.isSafeInteger(nat.dropped) && nat.dropped>0 && ms(nat.delayMs) && nat.delayMs>=1500);
    const route=mesh.find(m=>m.target===target);
    assert.ok(route?.dataChannel && route.carried && route.online && route.topology);
    const proof=proofs.find(m=>m.target===target);
    assert.ok(proof?.browser==="safari" && proof.wallet && proof.dataChannel && proof.webAuthn && proof.verified===8);
    const reuse=Object.fromEntries(["none","partial","observed"].map(value=>[value,direct.filter(r=>r.lanPorts.reuse===value).length]));
    return {target,...networkEvidence(direct),connections:direct.length,setup:latency(direct.map(r=>r.setupMs)),
      recovery:latency(direct.map(r=>r.recoveryMs)),reuse,ipv6:direct[0].v6?.opened===true,
      fallbackMs:fallback.setupMs,resetMs:nat.recoveryMs,dropped:nat.dropped,
      traced:connect.spans,...(checked?{dcs1Spans:checked.spans}:{}),proofs:proof.verified,mesh:true};
  });
}

function result(dir,options) {
  const runtimes=summarize(rows(dir,"invitation"),rows(dir,"mesh"),rows(dir,"mobile"),options);
  if(existsSync(join(dir,"loopback-results.jsonl"))) {
    const local=summarizeLoopback(rows(dir,"loopback"));
    for(const [i,r] of runtimes.entries()) {
      assert.equal(r.target,local[i].target);
      r.loopback6={sessions:local[i].sessions,spans:local[i].spans};
    }
  } else if(!options?.history && process.env.SAFARI_LOOPBACK_IPV6==="1") {
    throw Error("Missing requested IPv6 loopback results");
  }
  return runtimes;
}

export function verify(dir,commit,options) {
  assert.match(commit,/^[a-f0-9]{40}$/);
  assert.equal(basename(dir).split(".")[0],commit,"Stale Safari report");
  assert.equal(read(join(dir,"safari.exit")),"0","Safari job failed");
  const runtimes=result(dir,options);
  assert.deepEqual(JSON.parse(read(join(dir,"safari.json"))),{commit,runtimes});
  return runtimes;
}

function dashboard() {
  const history=[];
  for(const name of readdirSync(root)) {
    if(!/^[a-f0-9]{40}\.[a-zA-Z0-9]{8}$/.test(name)) continue;
    const dir=join(root,name);
    if(!existsSync(join(dir,"safari.exit"))) continue;
    const stamp=read(join(dir,"safari.start"));
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(stamp)) continue;
    const commit=name.slice(0,40);
    let runtimes=[];
    try {runtimes=verify(dir,commit,{history:true});} catch {} // Keep failed runs visible.
    history.push({stamp,commit:commit.slice(0,12),runtimes});
  }
  history.sort((a,b)=>b.stamp.localeCompare(a.stamp));
  const output=join(root,"safari.html");
  const template=read("scripts/safari-dashboard.html");
  writeFileSync(output+".tmp",template.replace("/*DATA*/[]",()=>JSON.stringify(history.slice(0,90))),{mode:0o600});
  renameSync(output+".tmp",output);
  console.log("Safari history",output);
}

function main([mode,path]) {
  if(mode==="--versions") console.log(versions.join(","));
  else if(mode==="--loopback" || mode==="--finish") {
    const commit=basename(path).split(".")[0];
    assert.match(commit,/^[a-f0-9]{40}$/);
    const loopback=mode==="--loopback";
    const runtimes=loopback?summarizeLoopback(rows(path,"loopback")):result(path);
    const name=loopback?"loopback.json":"safari.json";
    writeFileSync(join(path,name),JSON.stringify({commit,runtimes},null,2)+"\n",{mode:0o600});
    console.log(JSON.stringify(runtimes));
  } else if(mode==="--dashboard") dashboard();
  else if(mode==="--check") {
    const head=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
    if(path) assert.equal(JSON.parse(read(path)).sourceCommit,head,"Export differs from HEAD");
    const name=read(join(root,head+".latest"));
    assert.match(name,/^[a-f0-9]{40}\.[a-zA-Z0-9]{8}$/);
    verify(join(root,name),head);
    console.log("Safari simulator checks passed for",head);
  } else throw Error("Use --versions, --loopback DIR, --finish DIR, --dashboard or --check [RELEASE.json]");
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {main(process.argv.slice(2));}
  catch(error) {console.error("Safari verification failed.",error.message,"Run make ci-safari.");process.exitCode=1;}
}
