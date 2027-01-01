import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {launchBrowser,startStaticServer,withTimeout} from "./harness.mjs";

const {CONNECT_EDGE,CONNECT_BINDING,CONNECT_BROWSER="chromium",RPC_APP="webapp"}=process.env;
const codec=process.env.CONNECT_CODEC || "protobuf";
const {server,pageUrl}=await startStaticServer(RPC_APP+"/index.html");
const browser=await launchBrowser(CONNECT_BROWSER);
const processes=[];
async function start(...args) {
  const child=spawn(CONNECT_EDGE,["-binding",CONNECT_BINDING,"-origin",new URL(pageUrl).origin,"-websocket",...args]);
  processes.push(child);
  return withTimeout(new Promise((resolve,reject)=>{
    child.once("error",reject);
    child.stderr.on("data",bytes=>{
      const addr=String(bytes).match(/^listening (http:\/\/127\.0\.0\.1:\d+)/m);
      if(addr)resolve(addr[1]);
    });
    child.once("exit",()=>reject(Error("edge exited")));
  }),10000,"edge startup timeout");
}
try {
  const page=await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror",e=>console.log(e.message));
  if(process.env.CONNECT_DEBUG)page.on("console",m=>console.log(m.text()));
  page.on("response",r=>{if(r.status()===404)console.log("missing",r.url());});
  await page.goto(pageUrl+"?rpc=1");
  assert.ok(await page.isHidden("#drive-tools"));
  assert.ok(await page.locator("#rpc-tool").evaluate(el=>el.open));
  await page.waitForFunction(()=>!document.getElementById("rpc-run").disabled,null,{timeout:15000}).catch(async e=>{
    console.log(await page.locator("#status").textContent(),await page.locator("#rpc-status").textContent());
    throw e;
  });
  const descriptor=page.waitForEvent("download");
  await page.click("#rpc-descriptor");
  const file=await (await descriptor).path();
  await page.setInputFiles("#rpc-import",{name:"bad.bin",mimeType:"application/octet-stream",buffer:Buffer.from([0xff])});
  await page.waitForFunction(()=>document.getElementById("rpc-run").disabled);
  await page.setInputFiles("#rpc-import",file);
  await page.waitForFunction(()=>!document.getElementById("rpc-run").disabled);
  assert.equal(await page.locator("#rpc-method option").count(),4);
  console.log(CONNECT_BROWSER,"descriptor roundtrip OK");
  const urls={local:null,"grpc-local":null};
  const wasm=[];
  page.on("request",r=>{if (/dc_(bridge|connect)_wasm_bg.wasm/.test(r.url())) wasm.push(r.url());});
  if(CONNECT_EDGE) {
    const descriptor=codec==="dcs1"?["-dcs1-descriptor",process.env.DCS1_BINDING]:[];
    const http=await start("-mode","listen","-http-codec",codec,...descriptor,"--",process.execPath,"js/examples/echo_stdio.mjs","server");
    const gateway=await start("-mode","gateway","-dc-codec",codec,...descriptor,"-backend",http);
    Object.assign(urls,{connect:http,"grpc-web":http,"connect-dc":gateway,"grpc-dc":gateway});
  }
  assert.equal(await page.inputValue("#rpc-codec"),"protobuf");
  for(const backend of ["js","rust"]) {
   for(const [mode,base] of Object.entries(urls)) {
    await page.selectOption("#rpc-protocol",mode);
    if (mode==="grpc-web") {
      assert.ok(await page.isDisabled("#rpc-codec"));
      assert.equal(await page.inputValue("#rpc-codec"),"protobuf");
    } else await page.selectOption("#rpc-codec",codec);
    if (["connect","grpc-web"].includes(mode)) {
      assert.ok(await page.isHidden("#rpc-backend"));
      if (backend==="rust") continue;
    } else await page.selectOption("#rpc-backend",backend);
    if(base)await page.fill("#rpc-url",base);
    for(const [method,expected] of Object.entries({Unary:"echo: hello",ServerStream:'"index":2',ClientStream:"one+two",Bidi:'"message":"two"'})) {
      await page.selectOption("#rpc-method","/echo.Echo/"+method);
      if(mode==="grpc-web" && ["Bidi","ClientStream"].includes(method)){
        assert.ok(await page.isDisabled("#rpc-run"));continue;
      }
      await page.click("#rpc-run");
      await page.waitForFunction(()=>document.getElementById("rpc-stop").disabled);
      const status=await page.locator("#rpc-status").textContent();
      const output=await page.locator("#rpc-output").textContent();
      assert.ok(status.startsWith("OK") && output.includes(expected),[mode,method,status,output].join(" "));
      console.log(CONNECT_BROWSER,backend,mode,method,"OK");
    }
   }
   assert.equal(wasm.length,backend==="js"?(codec==="dcs1"?1:0):2,"load each selected WASM core only once");
  }
  await page.selectOption("#rpc-protocol","local");
  await page.selectOption("#rpc-method","/echo.Echo/Unary");
  await page.fill("#rpc-body",'{"message":"slow","delayMs":2000}');
  await page.click("#rpc-run");
  await page.click("#rpc-stop");
  await page.waitForFunction(()=>document.getElementById("rpc-status").textContent==="Cancelled");
  console.log(CONNECT_BROWSER,"cancel OK");
  await page.fill("#rpc-body",'{"message":"check"}');
  await page.click("#rpc-options summary");
  await page.fill("#rpc-md",'{"x-echo":"tag","authorization":"Bearer private-test-marker"}');
  await page.fill("#rpc-count","3");
  await page.check("#rpc-trace");
  await page.click("#rpc-run");
  await page.waitForFunction(()=>document.getElementById("rpc-status").textContent.includes("3 call(s)"));
  assert.match(await page.locator("#rpc-output").textContent(),/echo: check \[tag\]/);
  const download=page.waitForEvent("download");
  await page.click("#rpc-report");
  const text=await (await import("node:fs/promises")).readFile(await (await download).path(),"utf8");
  assert.doesNotMatch(text,/private-test-marker|authorization/);
  assert.equal(JSON.parse(text).backend,"rust");
  assert.equal(JSON.parse(text).codec,codec);
  const calls=JSON.parse(text).calls;
  assert.equal(new Set(calls.map(c=>c.traceId)).size,3);
  assert.ok(calls.every(c=>c.messages===1 && c.ms>=0));
  console.log(CONNECT_BROWSER,"timings and trace IDs OK");
}finally{
  for(const p of processes)p.kill();
  server.close();
  await browser.close();
}
