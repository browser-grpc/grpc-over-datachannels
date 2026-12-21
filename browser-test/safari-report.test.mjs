import test from "node:test";
import assert from "node:assert/strict";
import {summarize,verify} from "../scripts/safari-report.mjs";

function fixture() {
  const targets=["iOS 18.4","iOS 18.5"];
  const invitations=targets.flatMap(target=>Array.from({length:23},(_,i)=>({
    target,scenario:i<20?"direct":["fallback","connect","nat"][i-20],round:i+1,rounds:20,
    attempts:i===20?4:2,setupMs:20-i+10,recoveryMs:100+i,elapsedMs:50,
    image:true,first:true,direct:true,reconnected:true,stopped:true,lanPorts:{reuse:"none"},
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
});

test("fail on stale, incomplete or unverified evidence",()=>{
  assert.throws(()=>verify("a".repeat(40)+".12345678","b".repeat(40)),/Stale/);
  for(const change of [
    a=>a.pop(),a=>a[1]=a[0],a=>a[0].setupMs=NaN,a=>a[4].attempts++,
    a=>a[20].dropped6=0,a=>a[21].denied=0,a=>a[21].spans=7,
    a=>a[22].translated=false,a=>a[22].dropped="<script>",a=>a[22].delayMs=0,
    a=>a[23].direct=false,a=>a[24].lanPorts.reuse="unknown",
    (_,m)=>m[1].online=false,(_,m,p)=>p[2].revoked=0,(_,m,p)=>p[0].browser="chrome"
  ]) {
    const args=fixture();
    change(...args);
    assert.throws(()=>summarize(...args));
  }
});
