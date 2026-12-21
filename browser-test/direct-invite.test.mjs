import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir,networkInterfaces} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {launchBrowser} from "./harness.mjs";
import {buildClient} from "./build-invite.mjs";
import {start,discover} from "../examples/rendezvous/invite-server.mjs";
import {decodeInvite,encodeInvite,now} from "../examples/rendezvous/invite.mjs";
import {fakeStunServer} from "./rendezvous_fixture.mjs";

const out=mkdtempSync(join(tmpdir(),"direct-invite-"));
const address=Object.values(networkInterfaces()).flat().find(n=>n.family==="IPv4"&&!n.internal)?.address||"127.0.0.1";
const server=await start({address,fixture:true,out});
try {
  const sock=createSocket("udp4");
  const a=await fakeStunServer(),b=await fakeStunServer("127.0.0.3");
  try {
    sock.bind(0,"127.0.0.1");
    await once(sock,"listening");
    assert.equal(await discover(sock,[a.server]),"127.0.0.2:"+sock.address().port);
    await assert.rejects(discover(sock,[a.server,b.server]),/disagree/);
  } finally {sock.close();a.close();b.close();}
  const code=readFileSync(join(server.dir,"message.txt"),"utf8");
  assert.ok(readFileSync(join(server.dir,"share.html"),"utf8").includes("sms:?body="+encodeURIComponent(code)));
  const {descriptor,expires}=decodeInvite(code);
  assert.equal(descriptor.host,address);
  assert.ok(encodeInvite({...descriptor,host:"223.255.255.255",port:65535},now()+600).length<=160);
  assert.throws(()=>decodeInvite(code,expires),/expired/);
  for(const bad of [code+"?",code+"\r\na=candidate:1",code.replace(address,"127.0.0.999"),code.replace(address,"example.org")])
    assert.throws(()=>decodeInvite(bad));
  const path=await buildClient(out);
  for(const engine of ["webkit","firefox","chromium"]) {
    const browser=await launchBrowser(engine);
    try {
      for(const method of ["text","image",...(engine==="chromium"?["camera"]:[])]) {
        // Each invitation import starts with an empty browser profile.
        const page=await browser.newPage({viewport:{width:390,height:790}});
        const requests=[];
        await page.route(/^https?:/,route=>{requests.push("http");return route.abort();});
        page.on("websocket",()=>requests.push("ws"));
        page.on("pageerror",err=>console.error(engine,err.name));
        await page.goto(pathToFileURL(path).href);
        await page.evaluate(()=>{document.getElementById("retries").value=0;document.getElementById("seconds").value=45;});
        if(method==="text") {
          // Exercise the warning without sending traffic to a public STUN server.
          await page.evaluate(()=>{
            window.originalPeer=window.RTCPeerConnection;
            window.RTCPeerConnection=class {
              createDataChannel() {}
              async createOffer(){return {};}
              async setLocalDescription(){
                for(const port of [40500,40501])
                  this.onicecandidate({candidate:{type:"srflx",protocol:"udp",address:"192.0.2.5",port}});
                this.onicecandidate({candidate:null});
              }
              close(){window.checkClosed=true;}
            };
          });
          await page.locator("summary").click();
          await page.click("#comparePorts");
          await page.waitForFunction(()=>window.checkClosed===true);
          assert.match(await page.innerText("#portAdvice"),/wrong port.*mobile app/);
          assert.doesNotMatch(await page.innerText("#portAdvice"),/192\.0|4050/);
          assert.equal(await page.inputValue("#code"),"");
          await page.evaluate(()=>{window.RTCPeerConnection=window.originalPeer;});
          await page.locator("summary").click();
        }
        await page.fill("#code",code.replace(String(expires),String(now()-1)));
        assert.equal(await page.isDisabled("#dial"),true);
        assert.equal(await page.isVisible("#handoff"),false);
        if(method==="text") await page.fill("#code",code);
        else if(method==="camera") {
          await page.evaluate(async data=>{
            const image=new Image();
            const blob=new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:"image/png"});
            image.src=URL.createObjectURL(blob);
            await image.decode();
            const canvas=document.createElement("canvas");
            canvas.width=image.width;
            canvas.height=image.height;
            navigator.mediaDevices.getUserMedia=async()=>{
              const stream=canvas.captureStream(10);
              window.cameraTrack=stream.getVideoTracks()[0];
              canvas.getContext("2d").drawImage(image,0,0);
              return stream;
            };
          },readFileSync(join(server.dir,"invite.png"),"base64"));
          await page.click("#scan");
        } else await page.setInputFiles("#photo",join(server.dir,"invite.png"));
        await page.waitForFunction(value=>document.getElementById("code").value===value &&
          !document.getElementById("dial").disabled && !document.getElementById("result").textContent,code,{timeout:6000});
        assert.equal(await page.isVisible("#handoff"),true);
        if(method==="text") {
          await page.evaluate(()=>{window.confirm=()=>{window.asked=true;return false;};});
          await page.click("#handoff");
          assert.ok(await page.evaluate(()=>window.asked));
          // Revalidate on click even if a script bypasses the input handler.
          await page.evaluate(()=>{
            window.asked=false;
            document.getElementById("code").value="https://example.invalid";
          });
          await page.click("#handoff");
          assert.equal(await page.evaluate(()=>window.asked),false);
          await page.fill("#code",code);
        }
        if(method==="camera") assert.equal(await page.evaluate(()=>window.cameraTrack.readyState),"ended");
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.click("#dial");
        await page.waitForFunction(()=>/failed|passed/.test(document.getElementById("result").textContent),null,{timeout:35000});
        assert.match(await page.innerText("#result"),/4 RPC modes passed/);
        assert.deepEqual(requests,[]);
        console.log(engine,method,"direct UDP · four RPC modes · no HTTP or WebSocket");
        if(engine==="chromium" && method==="image") {
          await page.fill("#code",code.slice(0,-64)+"0".repeat(64));
          await page.click("#dial");
          await page.waitForFunction(()=>document.getElementById("result").textContent.includes("No relay"),null,{timeout:16000});
          assert.deepEqual(requests,[]);
          console.log("Incorrect certificate fingerprint rejected without fallback");
        }
        await page.close();
      }
    } finally {await browser.close();}
  }
} finally {
  server.close();
  rmSync(out,{recursive:true,force:true});
}
