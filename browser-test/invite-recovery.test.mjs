// Loopback fault fixture. A relay can reach the listener only from 127.0.0.2.
// A second test delays access until *after* the normal 15-second ICE timeout.
import {once} from "node:events";
import {createSocket} from "node:dgram";
import {execFile,spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import assert from "node:assert/strict";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {fakeStunServer} from "./rendezvous_fixture.mjs";
import {buildClient} from "./build-invite.mjs";
import {launchBrowser} from "./harness.mjs";

const root=mkdtempSync(join(tmpdir(),"invite-recovery-"));
const address="127.0.0.1";
const bind=async()=>{
  const s=createSocket("udp4");
  s.bind(0,address);
  await once(s,"listening");
  return s;
};
const close=[];
async function gate(allow) {
  const server=await start({out:root,address,fixture:true});
  close.push(()=>server.close());
  const proxy=await bind();
  close.push(()=>proxy.close());
  const port=server.socket.address().port;
  let client;
  proxy.on("message",(msg,from)=>{
    if(from.address===address && from.port===port) {
      if(client) proxy.send(msg,client.port,client.address);
    } else if(allow(from)) {
      client=from;
      proxy.send(msg,port,address);
    }
  });
  return readFileSync(join(server.dir,"message.txt"),"utf8").replace(":"+port+"/",":"+proxy.address().port+"/");
}
async function invoke(code,servers,relay="") {
  return new Promise((resolve,reject)=>{
    const cmd=process.env.DIRECT_ECHO_BIN||"apps/invite-ios/target/release/invite-ios";
    const child=execFile(cmd,[],{timeout:33000,env:{...process.env,RPC_TURN:relay}},(e,text)=>{
      if(e) reject(e);
      else resolve(text.trim());
    });
    child.stdin.end(code+" "+servers+"\n");
  });
}
try {
  const a=await fakeStunServer(),b=await fakeStunServer();
  close.push(a.close,b.close);
  let first;
  const ports=new Set();
  const delayed=await gate(src=>{
    first??=performance.now();
    ports.add(src.port);
    return performance.now()-first>16000;
  });
  const late=await invoke(delayed,a.server+","+b.server);
  assert.ok(/^reply grpc-dc:\/\/reply\/1\/.*\nok$/.test(late),"Delayed direct exchange failed");
  assert.equal(ports.size,1);
  console.log("Same native socket still accepting direct replies after 16 seconds");
  const reserve=await bind(),port=reserve.address().port;
  reserve.close();
  const credential=randomBytes(18).toString("hex"),udp=address+":"+port;
  writeFileSync(join(root,"turn.conf"),[
    "listening-ip="+address,"relay-ip=127.0.0.2","listening-port="+port,"no-tcp","no-tls","no-dtls","no-cli",
    "realm=localhost","user=local:"+credential,"lt-cred-mech","allow-loopback-peers","no-tcp-relay",
    "denied-peer-ip=0.0.0.0-255.255.255.255","allowed-peer-ip="+address,
    "pidfile="+join(root,"coturn.pid"),"relay-threads=1","log-file=stdout"
  ].join("\n")+"\n",{mode:0o600});
  const turn=spawn("turnserver",["-c",join(root,"turn.conf")],{stdio:"ignore"});
  await once(turn,"spawn");
  close.push(async()=>{if(turn.exitCode===null && !turn.signalCode){const ended=once(turn,"exit");turn.kill();await ended;}});
  await sleep(400);
  assert.equal(turn.exitCode,null);
  for(const native of [true,false]) {
    let direct=0,relay=0;
    const code=await gate(src=>{
      if(src.address==="127.0.0.2"){relay++;return true;}
      direct++;
      return false;
    });
    if(native) assert.equal(await invoke(code,"-",udp+"\nlocal\n"+credential),"ok");
    else {
      const browser=await launchBrowser("chromium");
      close.push(()=>browser.close());
      const page=await browser.newPage();
      await page.goto(pathToFileURL(await buildClient(root)).href);
      await page.fill("#code",code);
      await page.click("summary");
      await page.check("#useTurn");
      await page.fill("#turnJson",JSON.stringify([{urls:"turn:"+udp,username:"local",credential}]));
      await page.fill("#retries","0");
      await page.click("#dial");
      await page.waitForFunction(()=>!document.querySelector("#dial").disabled,null,{timeout:23000});
      assert.match(await page.innerText("#result"),/TURN relay connected .*4 RPC modes passed/);
    }
    assert.ok(direct>0 && relay>0,"Expected direct failure and relay traffic");
    console.log(native?"Native":"Chromium","four modes via explicit TURN fallback");
  }
} finally {
  for(const stop of close.reverse()) await stop();
  rmSync(root,{recursive:true,force:true});
}
