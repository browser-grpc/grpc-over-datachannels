import assert from "node:assert/strict";
import test from "node:test";
import {PathUnavailable,publicOnly,verifyRoute,waitForPath} from "./cellular-ice.mjs";

const candidate=(ip,type="srflx",protocol="udp")=>
  "a=candidate:1 1 "+protocol+" 100 "+ip+" 30000 typ "+type+"\r\n";
const lan=candidate("192.168.0.2","host")+candidate("peer.local","host")+
  candidate("100.64.0.1")+candidate("10.0.0.1")+candidate("172.20.10.2")+
  candidate("fd00::1")+candidate("8.8.8.8","relay")+candidate("8.8.4.4","srflx","tcp");

test("the selected remote path must match the advertised public network",()=>{
  const {ips}=publicOnly(candidate("1.1.1.1"),"peer");
  const route={address:"1.1.1.1",type:"srflx",protocol:"udp"};
  assert.equal(verifyRoute(route,ips),"srflx");
  assert.equal(verifyRoute({...route,type:"prflx"},ips),"prflx");
  for(const change of [{address:"10.0.0.1"},{address:"8.8.8.8"},{address:undefined},
    {type:"host"},{type:"relay"},{protocol:"tcp"}])
    assert.throws(()=>verifyRoute({...route,...change},ips),/Selected ICE/);
});

test("cross-network runs require a public UDP STUN candidate",()=>{
  assert.throws(()=>publicOnly(lan,"device"),/no public IPv4/);
  const good=candidate("1.1.1.1","srflx","UDP");
  const header="v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
  const result=publicOnly(header+lan+good,"device");
  assert.equal(result.sdp,header+good);
  assert.deepEqual([...result.ips],["1.1.1.1"]);
});

test("one shared public address disqualifies even a multi-homed peer",()=>{
  const {ips}=publicOnly(candidate("1.1.1.1")+candidate("8.8.8.8"),"home");
  assert.throws(()=>publicOnly(candidate("9.9.9.9")+candidate("8.8.8.8"),"iPad",ips),/share a public/);
  assert.doesNotThrow(()=>publicOnly(candidate("9.9.9.9"),"iPad",ips));
});

test("handoff retries missing STUN results and bounds the wait",async()=>{
  let attempts=0;
  const result=await waitForPath(()=>publicOnly(++attempts<3?lan:candidate("1.1.1.1"),"iPad"),1000,1);
  assert.equal(attempts,3);
  assert.equal(result.ips.size,1);
  await assert.rejects(waitForPath(()=>publicOnly(lan,"iPad"),0),PathUnavailable);
  await assert.rejects(waitForPath(()=>{throw Error("driver stopped");}),/driver stopped/);
});

test("an old home mapping cannot satisfy the cellular leg",async()=>{
  const home=new Set(["1.1.1.1"]);
  let attempts=0;
  const fresh=await waitForPath(()=>publicOnly(
    candidate(++attempts===1?"1.1.1.1":"9.9.9.9"),"iPad",home),1000,1);
  assert.deepEqual([...fresh.ips],["9.9.9.9"]);
  await assert.rejects(waitForPath(()=>publicOnly(candidate("1.1.1.1"),"iPad",home),0),/share a public/);
});
