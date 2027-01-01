import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchBrowser, startStaticServer, withTimeout } from "./harness.mjs";
import { finishTrial, pages, trialFixtures, trialPage, verify } from "./connect-pages.mjs";

const {CONNECT_EDGE,CONNECT_BINDING,CONNECT_REPORT_DIR,MATRIX_CLIENTS} = process.env;
const codec = process.env.CONNECT_CODEC || "protobuf";
const dcs1 = codec === "dcs1";
const engine = process.env.CONNECT_BROWSER || "chromium";
const tabs = engine === "webkit" ? {} : null;
const fixtures = trialFixtures(engine);
if (dcs1) {
  fixtures.set("browser-test/echo.connect.json",readFileSync(CONNECT_BINDING));
  fixtures.set("browser-test/echo.dcs1.json",readFileSync(process.env.DCS1_BINDING));
}
const clients = MATRIX_CLIENTS ? MATRIX_CLIENTS.split(",") : Object.keys(pages);
const {server,pageUrl} = await startStaticServer("browser-test",{isolated:true,fixtures});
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
  const row = {client:lang, transport, engine, codec, ok:false};
  results.push(row);
  const attempt = {browser, tabs}, cleanup = [];
  const sockets = [], requests = [];
  const types = {}, frames = new Set();
  function websocket(ws) {
    const path = new URL(ws.url()).pathname;
    sockets.push(path);
    if (dcs1) for (const event of ["framesent","framereceived"]) {
      ws.on(event,({payload}) => {
        if (Buffer.isBuffer(payload) && payload.toString("ascii",0,5) === "BDCS1") frames.add(event+" "+path);
      });
    }
  }
  function request(req) {
    if (req.method() !== "POST") return;
    const path = new URL(req.url()).pathname;
    requests.push(path);
    if (req.headers()["dc-struct-schema"]?.match(/^[0-9a-f]{64}$/)) types[path] = req.headers()["content-type"];
  }
  try {
    const listeners = {websocket, request, pageerror: err=>console.error(lang,err.message)};
    if (process.env.CONNECT_DEBUG) listeners.console = msg=>console.log(lang,msg.text());
    const page = await trialPage(attempt,"client",cleanup,pageUrl,listeners);
    const params = new URLSearchParams({lang,role:"client",transport,backend,codec});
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
      if (dcs1) {
        assert.equal(types["/echo.Echo/Unary"],"application/dcs1");
        assert.equal(types["/echo.Echo/ServerStream"],"application/connect+dcs1");
        for (const m of ["Bidi","ClientStream"]) for (const event of ["framesent","framereceived"]) {
          assert.ok(frames.has(event+" /echo.Echo/"+m),m+" missing DCS1 "+event);
        }
        Object.assign(row,{types,frames:[...frames]});
      }
    } else assert.ok(requests.includes("/grpc-dc/signal"));
    Object.assign(row,{ok:true,requests,sockets});
  } catch(err) {
    row.error = String(err);
  } finally {
    await finishTrial(attempt,row,cleanup);
  }
  if (!row.ok) process.exitCode = 1;
  console.log(engine,lang,transport,row.ok?"OK":row.error);
}

try {
  const descriptor = dcs1 ? ["-dcs1-descriptor",process.env.DCS1_BINDING] : [];
  const http = await edge("-mode","listen","-http-codec",codec,...descriptor,"--",process.execPath,"js/examples/echo_stdio.mjs","server");
  // A DCS1-capable listener must also accept the stock protobuf calls made
  // by this gateway. The browser talks DCS1 over the WebRTC connection.
  const gateway = await edge("-mode","gateway","-dc-codec",codec,...descriptor,"-backend",http);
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
    writeFileSync(join(CONNECT_REPORT_DIR,engine+(dcs1 ? "-edge-dcs1.json" : "-edge.json")),JSON.stringify(results,null,2));
  }
}
console.log("Browser Connect HTTP and gateway passed",results.filter(row=>row.ok).length,"/",results.length);
