// Run the native client against disposable loopback fixtures, with no public STUN.
import {execFile} from "node:child_process";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {fakeStunServer} from "./rendezvous_fixture.mjs";

const out=mkdtempSync(join(tmpdir(),"native-echo-rejection-"));
const fixtures=[];
async function probe(code,servers="-") {
  const bin=process.env.DIRECT_ECHO_BIN || "apps/invite-ios/target/release/invite-ios";
  return new Promise((resolve,reject)=>{
    const child=execFile(bin,[],{timeout:35000},(error,stdout)=>{
      if(error) reject(error);
      else resolve(stdout.trim());
    });
    child.stdin.end(code+" "+servers+"\n");
  });
}

try {
  const listener=await start({out,address:"127.0.0.1",fixture:true});
  fixtures.push(listener);
  const code=readFileSync(join(listener.dir,"message.txt"),"utf8");
  for(const address of ["127.0.0.2","127.0.0.3"]) fixtures.push(await fakeStunServer(address));
  const changed=await probe(code,fixtures.slice(1).map(s=>s.server).join(","));
  // Check exact failure output so an extra premature reply would fail, too.
  assert.ok(changed==="failed No stable UDP mapping","Unstable STUN must suppress the reply");
  assert.ok(await probe(code.replace(/\/\d{10}\//,"/1000000000/"))==="failed Invalid or expired invitation");
  const altered=code.slice(0,-1)+(code.endsWith("0")?"1":"0");
  assert.ok(await probe(altered)==="failed Direct ICE or pinned DTLS failed","Unexpected fingerprint accepted");
  assert.equal(await probe(code),"ok");
  console.log("Direct Echo rejected unstable mappings, expired invitations and a different fingerprint");
} finally {
  for(const f of fixtures) await f.close();
  rmSync(out,{recursive:true,force:true});
}
