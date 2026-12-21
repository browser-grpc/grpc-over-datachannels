// Local-only native clients. Control messages travel through pipes and SSH.
// The listener must see the same source from both STUN requests and the RPC.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {once} from "node:events";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {decodeInvite} from "../examples/rendezvous/invite.mjs";
import {answerCode} from "../examples/rendezvous/reply.mjs";
import {gatewayInfo,ipv6} from "../examples/rendezvous/routes.mjs";
import {compareListeners} from "./invite-ports.mjs";
import {macLanAddress} from "./invite-mac.mjs";

const remote=process.argv[2];
const address=process.env.DIRECT_LAN || (await gatewayInfo()).local;
const expected=remote?await macLanAddress():address;
const rounds=20;
const out=mkdtempSync(join(tmpdir(),"native-invite-"));

async function run(target) {
  const args=["-o","BatchMode=yes","-o","ConnectTimeout=10"];
  if(process.env.MOBILE_SSH_CONFIG) args.push("-F",process.env.MOBILE_SSH_CONFIG);
  if(remote && !/^Library\/Caches\/grpc-dc-invite\.[a-zA-Z0-9]+$/.test(remote)) throw Error("Invalid CI directory");
  const client=remote?
    spawn("ssh",[...args,"--",process.env.MOBILE_SSH_HOST,"cd "+remote+" && python3 apps/invite-ios/driver.py "+target],
      {stdio:["pipe","pipe","inherit"]}):
    spawn("apps/invite-ios/target/release/invite-ios",[],{stdio:["pipe","pipe","inherit"]});
  const closed=once(client,"close");
  client.stdin.on("error",()=>{});
  const lines=createInterface({input:client.stdout})[Symbol.asyncIterator]();
  async function next(ms=40000) {
    let timer;
    try {
      const item=await Promise.race([lines.next(),new Promise((_,fail)=>{
        timer=setTimeout(()=>fail(Error(target+" timed out")),ms);
      })]);
      if(item.done) throw Error(target+" stopped");
      if(item.value.startsWith("failed ")) throw Error(target+" "+item.value.slice(7,80));
      return item.value;
    } finally {clearTimeout(timer);}
  }
  try {
    if(remote && await next(160000)!=="ready") throw Error("Device did not start");
    for(let round=1;round<=rounds;round++){
      const server=await start({out,address,fixture:true});
      let probes;
      try {
        const code=readFileSync(join(server.dir,"message.txt"),"utf8");
        const invite=decodeInvite(code);
        probes=await compareListeners(address,expected,server.socket,invite.descriptor.icePwd);
        const time=performance.now();
        client.stdin.write(code+" "+probes.urls.map(url=>url.slice(5)).join(",")+"\n");
        const reply=await next();
        const port=Number(reply.match(/^reply grpc-dc:\/\/reply\/1\/[0-9.]+:(\d+)\//)?.[1]);
        if(!Number.isInteger(port) || reply!=="reply "+await answerCode(invite,expected,port))
          throw Error("Signed return endpoint mismatch");
        if(await next()!=="ok") throw Error("Echo RPC failed");
        const ports=probes.report();
        assert.deepEqual(ports,{discovery:[1,1],ice:1,shared:1,reuse:"observed"});
        assert.ok(probes.matches(port),"Return code must identify the authenticated ICE socket");
        console.log(JSON.stringify({target,round,modes:4,ports,ms:Math.round(performance.now()-time)}));
      } finally {probes?.close();await server.close();}
    }
    if(process.env.DIRECT_LOCAL_IPV6==="1" && target!=="android") {
      const host=ipv6();
      if(!host) throw Error("No IPv6 address on the LAN");
      const server=await start({out,address:host,fixture:true});
      try {
        const code=readFileSync(join(server.dir,"message.txt"),"utf8");
        client.stdin.write(code+" -\n");
        if(await next()!=="ok") throw Error("Local IPv6 Echo failed");
        console.log(JSON.stringify({target,localIPv6:true,modes:4}));
      } finally {await server.close();}
    }
  } finally {
    client.stdin.end();
    const timer=setTimeout(()=>client.kill(),35000);
    const [exit]=await closed;
    clearTimeout(timer);
    if(exit!==0) throw Error(target+" driver exited "+exit);
  }
}
try {
  for(const target of remote?["18.4","18.5","android"]:["linux"]) {
    try {await run(target);} catch(error) {console.error(target,error.message);process.exitCode=1;}
  }
} finally {rmSync(out,{recursive:true,force:true});}
