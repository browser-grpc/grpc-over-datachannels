// Two isolated users, real WebAuthn API with virtual CTAP2 and real DataChannels.
import { chromium } from "playwright";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {checkpoints} from "../examples/trust/checkpoints.mjs";
import {witness,listener} from "../examples/trust/witness.mjs";
import {randomBytes,createHash,createPublicKey} from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const socket=createServer().listen(0,"127.0.0.1");
await once(socket,"listening");
const port=socket.address().port;
socket.close();
const env={...process.env};
for (const name in env) if (name.startsWith("AUTH_")) delete env[name];
const adminKey=randomBytes(32).toString("hex");
const tmp=mkdtempSync(join(tmpdir(),"community-"));
const origin="http://localhost:"+port;
const vault=new DatabaseSync(join(tmp,"vault.sqlite"));
checkpoints(vault,origin);
const pem=vault.prepare("SELECT pem FROM roster_key").get().pem;
const fingerprint=createHash("sha256").update(createPublicKey(pem).export({type:"spki",format:"der"})).digest("hex");
vault.close();
const observer=witness(new DatabaseSync(":memory:"),origin,fingerprint);
const service=listener(observer).listen(0,"127.0.0.1");
await once(service,"listening");
const server=spawn(process.execPath,["server.mjs"],{
  cwd:fileURLToPath(new URL("../examples/passwordless",import.meta.url)),
  env:{...env,PORT:String(port),AUTH_DATABASE:join(tmp,"vault.sqlite"),
    TRUST_WITNESS_KEY:observer.pub,TRUST_WITNESS_URL:"http://127.0.0.1:"+service.address().port+"/attest",AUTH_TRUST:"1",TRUST_PRACTICE:"1",AUTH_ADMIN_TOKEN:adminKey},
  stdio:["ignore","pipe","inherit"],
});
let browser;
try {
  await Promise.race([once(server.stdout,"data"),once(server,"exit").then(()=>{throw Error("Vault stopped");})]);
  browser=await chromium.launch();

  async function check(page,id,pattern) {
    await page.click("#"+id,{timeout:10000});
    await page.waitForFunction(()=>!document.querySelector("#login").disabled,null,{timeout:45000});
    const text=await page.textContent("#output");
    assert.match(text,pattern,id+" → "+text);
  }
  const dashboard=await browser.newPage();
  await dashboard.goto(origin+"/admin");
  await dashboard.fill("#token",adminKey);
  await dashboard.click("#connect");
  await dashboard.waitForSelector("#communityPanel");
  const devices=new Map();
  async function sync(from,to) {
    const source=devices.get(from),dest=devices.get(to);
    const {credentials}=await source.cdp.send("WebAuthn.getCredentials",{authenticatorId:source.id});
    await dest.cdp.send("WebAuthn.clearCredentials",{authenticatorId:dest.id});
    await dest.cdp.send("WebAuthn.addCredential",{authenticatorId:dest.id,credential:credentials[0]});
  }
  async function person(source) {
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.addInitScript(()=>{
      window.connections=[];
      window.routes=[];
      window.RTCPeerConnection=class extends RTCPeerConnection{
        constructor(options){
          super(options);
          window.connections.push(this);
          this.addEventListener("connectionstatechange",()=>{
            if(this.connectionState==="connected"){
              const transport=this.sctp?.transport.iceTransport;
              window.routes.push({policy:this.getConfiguration().iceTransportPolicy,
                selected:transport?.getSelectedCandidatePair()?.local.type});
            }
          });
        }
      };
    });
    page.on("pageerror",e=>console.error(e.message));
    page.on("console",msg=>{if (msg.type()==="error") console.error(msg.text().slice(0,190));});
    page.on("dialog",dialog=>dialog.accept());
    const cdp=await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const {authenticatorId:id}=await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
      protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true,
    }});
    await page.goto(origin);
    await page.waitForSelector("#trust",{timeout:6500});
    devices.set(page,{cdp,id});
    if (source) {
      await sync(source,page);
      await check(page,"login",/Signed in/);
      await check(page,"profile",/updated/);
      return page;
    }
    const last=await dashboard.textContent("#code");
    await dashboard.click("#invite");
    await dashboard.waitForFunction(old=>document.querySelector("#code").textContent!==old,last);
    await page.fill("#invite",await dashboard.textContent("#code"));
    await check(page,"register",/Registered/);
    await check(page,"login",/Signed in/);
    await check(page,"join",/Membership created/);
    return page;
  }
  const a=await person(),b=await person();
  await check(a,"offer",/Share privately/);
  const invite=await a.textContent("#outCode");
  assert.equal(invite.length,43);
  assert.ok(await a.isVisible("#inviteQR"));
  // Feed the rendered invitation through the actual video decoder without
  // granting camera access to the test runner.
  const pixels=await a.evaluate(()=>{
    const qr=document.querySelector("#inviteQR");
    return [...qr.getContext("2d").getImageData(0,0,200,200).data];
  });
  await b.evaluate(data=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const canvas=document.createElement("canvas");
      canvas.width=canvas.height=200;
      const ctx=canvas.getContext("2d");
      const frame=new ImageData(new Uint8ClampedArray(data),200);
      const stream=canvas.captureStream(10);
      ctx.putImageData(frame,0,0);
      window.testTrack=stream.getVideoTracks()[0];
      return stream;
    };
  },pixels);
  await check(b,"scan",/Review the invitation/);
  assert.equal(await b.inputValue("#inCode"),invite);
  assert.equal(await b.evaluate(()=>window.testTrack.readyState),"ended");
  await check(b,"meet",/comparison code/);
  await check(a,"profile",/updated/);
  assert.ok((await a.textContent("#phrase")).includes(await b.textContent("#compare")));
  await check(a,"seal",/confirmed by both/);
  await check(b,"profile",/updated/);
  for (const page of [a,b]) assert.match(await page.textContent("#membership"),/Eligible/);
  await a.reload();
  await a.waitForSelector("#trust");
  await check(a,"login",/Signed in/);
  await check(a,"profile",/updated/);
  // Close established transports and interrupt signaling. A fresh click
  // must reconnect, while no operation is replayed in the background.
  await a.evaluate(()=>window.connections.forEach(pc=>pc.close()));
  await a.context().setOffline(true);
  try {await check(a,"profile",/Failed to fetch/);}
  finally {await a.context().setOffline(false);}
  await check(a,"profile",/updated/);
  await check(a,"read",/Authorized/);
  await check(a,"inspect",/history checked/);
  if(process.env.TRUST_TURN_URL){
    const routes=await a.evaluate(()=>window.routes.filter(r=>r.policy==="relay"));
    assert.ok(routes.length && routes.every(r=>r.selected==="relay"),JSON.stringify(routes));
    console.log("TURN-only proof connection selected a relay candidate after reconnect");
  }
  assert.match(await a.textContent("#checkpoint"),/Witness signature verified/);
  await check(a,"yes",/Anonymous vote accepted/);
  await check(a,"no",/^7 /);
  await check(b,"no",/Anonymous vote accepted/);
  assert.equal(await a.textContent("#checkpoint"),await b.textContent("#checkpoint"));
  await a.fill("#comment","Meet outside the library");
  await check(a,"post",/posted/);
  await a.fill("#comment","<b>Plain text</b>");
  await check(a,"post",/^7 /);
  await a.selectOption("#slot","1");
  await check(a,"post",/posted/);
  assert.equal(await a.locator("#trustProgress").getAttribute("value"),"5");
  await check(b,"recent",/loaded/);
  assert.deepEqual(await b.locator("#comments li").allTextContents(),["<b>Plain text</b>","Meet outside the library"]);
  assert.equal(await b.locator("#comments b").count(),0);
  await dashboard.waitForFunction(()=>document.querySelector("#community").textContent.includes("4 proofs today"));
  assert.doesNotMatch(await dashboard.textContent("#community"),/library|Plain text/);
  await check(a,"delegate",/created/);
  const token=await a.inputValue("#botToken");
  await check(a,"pingBot",/29 left/);
  await check(a,"stopBot",/revoked/);
  await b.fill("#botToken",token);
  await check(b,"pingBot",/^7 /);
  // Model a synced passkey on a second device with completely separate IndexedDB.
  await b.click("#watch");
  await b.waitForFunction(()=>document.querySelector("#watchStatus").textContent.includes("Watching") || !document.querySelector("#login").disabled,null,{timeout:15000});
  assert.match(await b.textContent("#watchStatus"),/Watching/,await b.textContent("#output"));
  const next=await person(a);
  await check(next,"yes",/browser that enrolled/);
  await check(next,"prepare",/original device/);
  await sync(next,a);
  await a.fill("#replacement",await next.textContent("#transferCode"));
  await check(a,"transfer",/Key replaced/);
  await b.waitForFunction(()=>!document.querySelector("#login").disabled);
  assert.match(await b.textContent("#output"),/^7 /);
  await check(next,"profile",/updated/);
  assert.match(await next.textContent("#membership"),/activates next UTC day/);
  await a.locator("#links button").click();
  await a.waitForFunction(()=>document.querySelector("#output").textContent.includes("withdrawn"));
  await check(b,"profile",/updated/);
  assert.match(await b.textContent("#membership"),/Building history/);
  await check(a,"leave",/removed/);
  await dashboard.click("#lock");
  assert.equal(await dashboard.textContent("#community"),"");
  console.log("QR confirmation, proof quotas, signed roster, key migration, dashboard and revocation OK");
} finally {
  server.kill();
  service.close();
  await browser?.close();
  rmSync(tmp,{recursive:true,force:true});
}
