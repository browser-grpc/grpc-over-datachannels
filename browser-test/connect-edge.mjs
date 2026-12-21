import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchBrowser, startStaticServer, withTimeout } from "./harness.mjs";
import { pages, verify } from "./connect-pages.mjs";

const {CONNECT_EDGE,CONNECT_BINDING,CONNECT_REPORT_DIR,MATRIX_CLIENTS} = process.env;
const engine = process.env.CONNECT_BROWSER || "chromium";
const clients = MATRIX_CLIENTS ? MATRIX_CLIENTS.split(",") : Object.keys(pages);
const {server,pageUrl} = await startStaticServer("browser-test",{isolated:true});
const origin = new URL(pageUrl).origin;
const results = [], processes = [];
const browser = await launchBrowser(engine);
async function edge(...args) {
  const p = spawn(CONNECT_EDGE, ["-binding",CONNECT_BINDING,"-origin",origin,"-trace","-websocket",...args]);
  processes.push(p);
  p.done = new Promise(resolve => p.once("close",resolve));
  return withTimeout(new Promise((resolve,reject)=>{
    let log = "";
    p.on("error",reject);
    p.stderr.on("data",data=>{
      log += data;
      const url = log.match(/^listening (http:\/\/127\.0\.0\.1:\d+)$/m);
      if (url) resolve(url[1]);
      if (process.env.CONNECT_DEBUG) console.log(String(data).trim());
    });
    p.done.then(code=>reject(Error("edge exited " + code + log)));
  }),10000,"edge startup timeout");
}

async function exercise(lang, transport, backend) {
  const row = {client:lang, transport, engine, ok:false};
  results.push(row);
  const page = await browser.newPage();
  const sockets = [], requests = [];
  page.on("websocket", ws => sockets.push(new URL(ws.url()).pathname));
  page.on("request", req => {if (req.method() === "POST") requests.push(new URL(req.url()).pathname);});
  page.on("pageerror", err=>console.error(lang,err.message));
  if (process.env.CONNECT_DEBUG) page.on("console", msg=>console.log(lang,msg.text()));
  try {
    const params = new URLSearchParams({lang,role:"client",transport,backend});
    await page.goto(pageUrl + "/" + pages[lang][0] + "?" + params);
    await page.waitForFunction(() => window.__runWasm || window.__runDart, null, {timeout:10000});
    if (transport === "connect") {
      await page.waitForFunction(()=>window.__offer);
      await page.evaluate(async base => {
        const res = await fetch(base+"/grpc-dc/signal",{
          method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({type:"offer",sdp:window.__offer}),
        });
        if (!res.ok) throw Error(await res.text());
        await window.__acceptAnswer((await res.json()).sdp);
      },backend);
    }
    const output = await withTimeout(page.evaluate(async () => {
      try { return await (window.__runWasm ?? window.__runDart)(); }
      catch(e) { throw Error(e.message ?? String(e)); }
    }),20000,"RPC timed out");
    if (process.env.CONNECT_DEBUG) console.log(lang,JSON.stringify(output));
    verify(output,lang);
    if (transport === "http") {
      for (const m of ["Unary","ServerStream"]) assert.ok(requests.includes("/echo.Echo/"+m), m+" missing POST");
      for (const m of ["Bidi","ClientStream"]) assert.ok(sockets.includes("/echo.Echo/"+m), m+" missing WebSocket");
    } else assert.ok(requests.includes("/grpc-dc/signal"));
    Object.assign(row,{ok:true,requests,sockets});
  } catch(err) {row.error=String(err);process.exitCode=1;}
  finally {await page.close();}
  console.log(engine,lang,transport,row.ok?"OK":row.error);
}

try {
  const http = await edge("-mode","listen","--",process.execPath,"js/examples/echo_stdio.mjs","server");
  const gateway = await edge("-mode","gateway","-backend",http);
  for (const lang of clients) {
    await exercise(lang,"http",http);
    await exercise(lang,"connect",gateway);
  }
} finally {
  for (const p of processes.reverse()) {p.kill();await p.done;}
  server.close();
  await browser.close();
  if (CONNECT_REPORT_DIR) {
    mkdirSync(CONNECT_REPORT_DIR,{recursive:true});
    writeFileSync(join(CONNECT_REPORT_DIR,engine+"-edge.json"),JSON.stringify(results,null,2));
  }
}
console.log("Browser Connect HTTP and gateway passed",results.filter(row=>row.ok).length,"/",results.length);
