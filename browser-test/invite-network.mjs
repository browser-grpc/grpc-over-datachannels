import {execFileSync} from "node:child_process";
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {buildClient} from "./build-invite.mjs";
import {launchBrowser} from "./harness.mjs";
import {StunMessage,bindingSuccess} from "../webrtc/js/stun.js";

const [role,dir,mode]=process.argv.slice(2);
const signal=(file,data)=>writeFileSync(join(dir,file),data);
const stun="11.20.0.1:3478";
if(role==="stun") {
  const socket=createSocket("udp4");
  socket.on("message",(buf,from)=>{
    const request=StunMessage.decode(buf);
    if(request?.type===1) socket.send(bindingSuccess(request,from,null),from.port,from.address);
  });
  socket.bind(3478,"11.20.0.1");
  await once(socket,"listening");
  signal("ready","yes");
} else if(role==="server") {
  const server=await start(mode==="ipv6"?{out:dir,address:"2001:db9::1"}:
    {out:dir,address:"192.168.42.2",dual:mode==="handoff"?"2001:db9::1":undefined,port:{mapped:4001,handoff:4001,blocked:4002,return:4003,restricted:4004,unstable:4005}[mode],servers:[stun]});
  signal(mode,server.dir);
  process.once("SIGTERM",()=>server.close());
} else if(role==="browser") {
  await exercise();
} else throw Error("Unexpected test role");

async function exercise() {
  const folder=readFileSync(join(dir,mode),"utf8");
  const file=await buildClient(dir,"stun:"+stun);
  const browser=await launchBrowser("chromium");
  try {
    const page=await browser.newPage();
    const traffic=[];
    await page.route(/^https?:/,r=>{traffic.push("HTTP");return r.abort();});
    page.on("websocket",()=>traffic.push("WS"));
    await page.goto(pathToFileURL(file).href);
    const twoWay=["return","restricted","unstable"].includes(mode);
    const blocked=["blocked","restricted","unstable"].includes(mode);
    await page.evaluate(seconds=>{
      document.getElementById("retries").value=0;
      document.getElementById("seconds").value=seconds;
    },blocked?12:45);
    await page.setInputFiles("#photo",join(folder,"invite.png"));
    await page.waitForFunction(()=>!document.getElementById("dial").disabled,null,{timeout:5000});
    if(twoWay) {
      await page.locator("summary").click();
      await page.check("#two");
    }
    if(mode==="handoff") {
      await page.locator("summary").click();
      await page.check("#keep");
      await page.evaluate(()=>{
        window.peers=[];
        window.RTCPeerConnection=class extends RTCPeerConnection {
          constructor(config) {super(config);window.peers.push(this);}
        };
      });
    }
    await page.click("#dial");
    if(mode==="handoff") {
      async function check(address,minPeers) {
        const deadline=Date.now()+23000;
        while(Date.now()<deadline) {
          if(await page.evaluate(async ([expected,min])=>{
            const pc=window.peers.at(-1);
            if(window.peers.length<min || pc.connectionState!=="connected" ||
               !document.querySelector("#result").textContent.includes("4 RPC modes passed")) return false;
            const stats=await pc.getStats();
            return [...stats.values()].some(pair=>pair.type==="candidate-pair" && pair.nominated &&
              pair.state==="succeeded" && stats.get(pair.remoteCandidateId)?.address===expected);
          },[address,minPeers])) return;
          await page.waitForTimeout(100);
        }
        throw Error("Missing nominated path after handoff: "+await page.innerText("#result"));
      }
      await check("2001:db9::1",1);
      // This process runs inside the isolated handset namespace. Simulate a
      // lost interface and notify the app of closure without loading a new QR.
      execFileSync("ip",["link","set","v6client","down"]);
      try {
        await page.evaluate(()=>window.peers[0].close());
        await check("11.20.0.2",2);
        const counts=await page.evaluate(()=>window.peers.map(pc=>pc.getConfiguration().iceServers.length));
        console.log("Peer ICE server counts",counts);
        assert.ok(counts.length>=2 && counts.every(n=>n===0));
        assert.deepEqual(traffic,[]);
        console.log("handoff IPv6 to IPv4 · same QR · four RPC modes on each path");
        await page.click("#cancel");
      } finally {execFileSync("ip",["link","set","v6client","up"]);}
      return;
    }
    if(twoWay) {
      await page.waitForSelector("#response:visible",{timeout:9000});
      const data=await page.locator("#returnQR").evaluate(c=>c.toDataURL().split(",")[1]);
      writeFileSync(join(folder,"reply.png"),Buffer.from(data,"base64"));
    }
    await page.waitForFunction(()=>!document.querySelector("#dial").disabled,null,{timeout:52000});
    const result=await page.innerText("#result");
    assert.match(result,blocked?/No relay was used/:/4 RPC modes passed/);
    assert.deepEqual(traffic,[]);
    console.log(mode,result);
  } finally {await browser.close();}
}
