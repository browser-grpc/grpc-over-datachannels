import {existsSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {launchBrowser,runEngines,startStaticServer,withTimeout} from "./harness.mjs";
import {exerciseBackends} from "./backend-fixture.mjs";
const binding = JSON.parse(await readFile(new URL("./echo.connect.json",import.meta.url)));
const app = process.env.RPC_APP || (existsSync(new URL("../webapp/assets/app/",import.meta.url)) ? "webapp" : "docs/app");
const assets = app + "/assets/app/";
const baseURL = new URL("../" + assets,import.meta.url);
console.log("Node",await exerciseBackends({baseURL,binding}));
if (process.argv[2]!=="node") {
  const {server,pageUrl}=await startStaticServer("backend.html",{fixtures:new Map([["backend.html","<!doctype html>"]])});
  try {
    await runEngines(process.argv[2],async engine=>{
      const browser=await launchBrowser(engine);
      try {
        const page=await browser.newPage();
        const errors=[];
        page.on("pageerror",e=>errors.push(e.message));
        await page.goto(pageUrl);
        const passed=await withTimeout(page.evaluate(async ({binding,assets})=>{
          const {exerciseBackends}=await import("/browser-test/backend-fixture.mjs");
          const channels=async ()=>{
            const a=new RTCPeerConnection(), b=new RTCPeerConnection();
            const on=(target,event)=>new Promise(resolve=>target.addEventListener(event,resolve,{once:true}));
            const dc=a.createDataChannel("backend");
            const remote=on(b,"datachannel");
            const exchange=async (x,y)=>{
              await x.setLocalDescription();
              if (x.iceGatheringState!=="complete") await new Promise(resolve=>{
                x.onicegatheringstatechange=()=>{if(x.iceGatheringState==="complete") resolve();};
              });
              await y.setRemoteDescription(x.localDescription);
            };
            try {
              await exchange(a,b);
              await exchange(b,a);
              const channels=[dc,(await remote).channel];
              for(const c of channels) if(c.readyState!=="open") await on(c,"open");
              return {channels,close:()=>{a.close();b.close();}};
            } catch (error) { a.close(); b.close(); throw error; }
          };
          return exerciseBackends({baseURL:new URL("/"+assets,location.href),binding,channels});
        },{binding,assets}),120000,"backend pairs");
        if(errors.length || passed.length!==12) throw Error(engine+" "+JSON.stringify({errors,passed}));
        console.log(engine,passed);
      } finally {await browser.close();}
    });
  } finally {server.close();}
}
