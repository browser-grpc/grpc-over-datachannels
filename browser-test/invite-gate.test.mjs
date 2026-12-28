import test from "node:test";
import assert from "node:assert/strict";
import {requireConnection} from "./invite-gate.mjs";
import {withWifi} from "./invite-mac.mjs";

const ok={image:true,first:true,direct:true,stopped:true,accepted:true};
const path={distinct:true,verified:1,appData:true,matched:true,samePublicIP:true};
test("the public gate needs four RPCs, verified ICE, DTLS traffic and a matching route",()=>{
  requireConnection(ok,path,true);
  for(const key of Object.keys(ok)) assert.throws(()=>requireConnection({...ok,[key]:false},path,true));
  for(const key of Object.keys(path)) assert.throws(()=>requireConnection(ok,{...path,[key]:false},true));
  assert.throws(()=>requireConnection({...ok,error:"timeout"},path,true));
  assert.throws(()=>requireConnection(ok,path,false));
  requireConnection({...ok,reconnected:true},{},false);
});

function mock(status="restored") {
  const closed=Promise.withResolvers();
  const steps=["ready",status];
  return {closed:closed.promise,read:async()=>steps.shift(),ended:false,
    end(){this.ended=true;closed.resolve([0]);}};
}
test("restore Ethernet on success and on failed browser runs",async()=>{
  for(const fail of [false,true]) {
    const host=mock();
    const running=withWifi(async()=>{if(fail) throw Error("broken browser");},()=>host);
    if(fail) await assert.rejects(running,/broken browser/);
    else await running;
    assert.equal(host.ended,true);
  }
  await assert.rejects(withWifi(async()=>{},()=>mock("failed")),/Restoration/);
});

test("a disconnected Wi-Fi controller cancels the active round",async()=>{
  const host=mock();
  await assert.rejects(withWifi(async signal=>{
    host.end();
    await new Promise(resolve=>signal.addEventListener("abort",resolve));
  },()=>host),/lease ended early/);
});

test("compare authenticated ICE against both STUN listeners without reporting addresses",async()=>{
  const {comparePorts}=await import("./invite-ports.mjs");
  const report=(a,b,c)=>comparePorts([new Set(a),new Set(b)],new Set(c));
  assert.equal(report([],[],[]).reuse,"unknown");
  assert.equal(report([1],[],[1]).reuse,"unknown");
  assert.equal(report([1],[2],[3]).reuse,"none");
  assert.equal(report([1],[2],[1]).reuse,"partial");
  assert.equal(report([1,2],[1,2],[1,2]).reuse,"observed");
  assert.equal(report([1,2],[1,2],[3]).discoveryShared,2);
  assert.deepEqual(report([4001],[4002],[4003]),{discovery:[1,1],discoveryShared:0,ice:1,shared:0,reuse:"none"});
});
