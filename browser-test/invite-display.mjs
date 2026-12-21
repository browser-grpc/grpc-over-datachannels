// Manual two-screen check. The LAN serves only a public client bundle.
// The invitation and return code stay on the operator's browser and disk.
import {chromium} from "playwright";
import {createRequire} from "node:module";
import {createServer} from "node:http";
import {once} from "node:events";
import {randomBytes} from "node:crypto";
import {join} from "node:path";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {buildClient} from "./build-invite.mjs";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {gatewayInfo,stunEndpoints} from "../examples/rendezvous/routes.mjs";
const qr=createRequire(new URL("../examples/mesh/package.json",import.meta.url))("qrcode");
const out=mkdtempSync(join(tmpdir(),"direct-screen-"));
const {local}=await gatewayInfo();
const path="/"+randomBytes(15).toString("hex");
const browser=await chromium.launch({headless:false,executablePath:process.env.DISPLAY_BROWSER,args:["--start-maximized"]});
let instance,http,timeout,delivered=false;
const stop=()=>{http?.close();void browser.close();};
process.once("SIGTERM",stop);
process.once("SIGINT",stop);
try {
  const page=await browser.newPage({viewport:null});
  const html=readFileSync(await buildClient(out),"utf8").replace('id="two"','id="two" checked').replace('value="120" id="seconds"','value="240" id="seconds"');
  http=createServer((req,res)=>{
    if(req.url!==path || req.method!=="GET" || !req.socket.remoteAddress.startsWith(local.split(".").slice(0,3).join(".")+"."))
      return res.writeHead(404).end();
    res.writeHead(200,{"content-type":"text/html","cache-control":"no-store","referrer-policy":"no-referrer"});
    delivered=true;
    res.end(html,()=>{console.log("Client delivered");http.close();});
  });
  http.listen(0,local);
  await once(http,"listening");
  const url="http://"+local+":"+http.address().port+path;
  const closed=once(http,"close");
  page.once("close",()=>http.close());
  await page.setContent(`<title>Direct invitation test</title><style>
    body{font:21px system-ui;color:#123e41;text-align:center;background:#edf5f3;margin:3vh auto}
    img{height:min(58vh,72vw);display:block;margin:auto}h1{font-size:32px}
    p{max-width:860px;margin:1em auto}textarea{width:min(44rem,80%);font-size:18px}
    button{font:inherit;padding:10px 18px;background:#07594e;color:#fff;border:none;border-radius:6px}
    </style><h1>1 · Load the client on Deco Wi-Fi</h1>
    <p>Scan this QR with the iPad camera. Open the local link in Safari and keep the page open.</p>
    <img src="${await qr.toDataURL(url,{scale:10})}"><p>${url}</p>`);
  console.log("Client QR on screen");
  timeout=setTimeout(()=>http.close(),600000);
  await closed;
  if(!delivered || page.isClosed()) throw Error("Stopped before the client loaded");
  clearTimeout(timeout);
  instance=await start({out,servers:await stunEndpoints()});
  await page.setContent(`<title>Direct invitation test</title><style>
    body{font:19px system-ui;color:#123e41;text-align:center;background:#edf5f3;margin:2vh auto}
    img{height:min(63vh,72vw);display:block;margin:auto}h1{font-size:30px}
    p{max-width:900px;margin:.7em auto}textarea{width:min(44rem,80%);font-size:18px}
    button{font:inherit;padding:10px 18px;background:#07594e;color:#fff;border:none;border-radius:6px}
    </style><h1>2 · Photograph this invitation</h1>
    <p>Switch the iPad to the iPhone hotspot. Return to the same Safari tab. Choose <b>QR image</b> and use the photo. Tap <b>Connect directly</b>. Leave Safari open.</p>
    <img src="data:image/png;base64,${readFileSync(join(instance.dir,"invite.png")).toString("base64")}">
    <p id="status">Waiting for the return code</p>
    <textarea autocomplete="off" spellcheck="false" placeholder="Optional manual return code"></textarea>
    <button>Accept reply</button>`);
  await page.exposeFunction("accept",async code=>{
    try {await instance.acceptReply(code);return "Reply accepted";}
    catch {return "Reply rejected";}
  });
  await page.evaluate(()=>document.querySelector("button").onclick=async()=>{
    const box=document.querySelector("textarea");
    document.querySelector("#status").textContent=await window.accept(box.value);
    box.value="";
  });
  console.log("Invitation QR on screen");
  await Promise.race([once(page,"close"),new Promise(resolve=>{timeout=setTimeout(resolve,600000);})]);
} finally {
  clearTimeout(timeout);
  http?.close();
  await instance?.close();
  await browser.close();
  rmSync(out,{recursive:true,force:true});
}
