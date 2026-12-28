// Exercise the product of the generator in a fresh folder with no node_modules.
import assert from "node:assert/strict";
import {spawn,execFile} from "node:child_process";
import {readFile,mkdtemp,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {launchBrowser,startStaticServer,withTimeout} from "./harness.mjs";

const run=promisify(execFile);
const engine=process.argv[2] || "chromium";
const {server,pageUrl}=await startStaticServer((process.env.RPC_APP || "webapp")+"/index.html");
const browser=await launchBrowser(engine);
const temp=await mkdtemp(join(tmpdir(),"app test "));
const page=await browser.newPage();
const children=[];
const config=dir=>readFile(join(dir,"app.json"),"utf8").then(JSON.parse);
let n=0;
function debug(p) {
  p.setDefaultTimeout(15000);
  p.on("pageerror",e=>console.log("Page error",e.message));
  p.on("response",r=>{if (!r.ok()) console.log("HTTP",r.status(),r.url());});
}
debug(page);
async function generate(preset,transport,before) {
  await page.selectOption("#app-preset",preset);
  if (transport) await page.selectOption("#app-transport",transport);
  if (before) await before();
  const ready=page.waitForEvent("download");
  await page.click("#app-download");
  const zip=await ready.catch(async err=>{
    console.log("Builder:",await page.textContent("#app-status"));
    throw err;
  });
  const cwd=join(temp,"project "+(++n));
  await run("unzip",["-oq",await zip.path(),"-d",cwd]);
  const manifest=JSON.parse(await readFile(join(cwd,"manifest.json"),"utf8"));
  assert.deepEqual(manifest.missing,[]);
  assert.ok(manifest.files.includes("schema.bin") && manifest.files.includes("project/core.mjs"));
  return cwd;
}

async function listen(cwd,env={}) {
  let log="";
  const child=spawn(process.execPath,["start.mjs"],{cwd,env:{...process.env,PORT:"0",...env}});
  children.push(child);
  child.stderr.on("data",data=>{log+=data;});
  const base=await withTimeout(new Promise((resolve,reject)=>{
    child.once("error",reject);
    child.once("exit",()=>reject(Error("Host exited "+log.slice(-900))));
    child.stdout.on("data",data=>{
      const url=String(data).match(/Listening (https?:\/\/\S+)/);
      if (url) resolve(url[1]);
    });
  }),12000,"No listening address");
  return {base,child,log:()=>log};
}

async function cli(cwd,base,env={}) {
  const {stdout}=await run(process.execPath,["client.mjs"],{cwd,timeout:26000,env:{...process.env,...env,...(base?{RPC_URL:base}:{})}});
  const rows=stdout.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length,6);
  assert.equal(new Set(rows.map(r=>r.path)).size,4);
  assert.ok(rows.every(r=>r.value.message==="hello"));
}

async function tab(url) {
  const p=await browser.newPage();
  debug(p);
  // Keep bounded phase timings for failed dials, never candidate addresses,
  // invitations or payloads. Preserve the generated app's own deadline.
  await p.addInitScript(()=>{
    if (!window.RTCPeerConnection) return;
    const phases=window.__rtcPhases=[];
    let id=0;
    window.RTCPeerConnection=new Proxy(window.RTCPeerConnection,{
      construct(target,args,newTarget) {
        const pc=Reflect.construct(target,args,newTarget);
        const number=++id;
        function record(event) {
          phases.push([number,Math.round(performance.now()),event.type,
            pc.iceGatheringState,pc.iceConnectionState,pc.connectionState]);
          if (phases.length>40) phases.shift();
        }
        for (const name of ["icegatheringstatechange","iceconnectionstatechange",
          "signalingstatechange","connectionstatechange","datachannel"]) pc.addEventListener(name,record);
        return pc;
      }
    });
  });
  await p.goto(url);
  await p.waitForFunction(()=>document.getElementById("status").textContent==="Ready");
  return p;
}
async function web(p) {
  for (const path of await p.locator("#method option").allTextContents()) {
    await p.selectOption("#method",path);
    await p.click("#start");
    await p.waitForFunction(()=>document.getElementById("stop").disabled);
    const status=await p.textContent("#status");
    const body=await p.textContent("#output");
    assert.match(status,/^OK/,path+" "+status);
    assert.ok(body.includes("hello"),path+" "+body);
    assert.match(status,new RegExp((/ServerStream|Bidi/.test(path)?2:1)+" replies"));
  }
}
async function check(preset,t,env,{stall=false}={}) {
  const cwd=await generate(preset,t);
  const c=await config(cwd);
  const pages=[];
  let host;
  try {
    if (c.client==="node" && /stdio|local/.test(c.transport)) await cli(cwd);
    else {
      host=await listen(cwd,env);
      if (c.server==="browser" && c.transport.endsWith("-dc")) {
        const serving=await tab(host.base+"/?server");
        pages.push(serving);
        await serving.click("#start");
        await serving.waitForFunction(()=>document.getElementById("status").textContent==="Listening");
      }
      if (c.client==="node") await cli(cwd,host.base,env);
      else {
        const client=await tab(host.base);
        pages.push(client);
        if (stall) await client.evaluate(()=>{
          // The server has answered. The first client never installs the SDP.
          const original=RTCPeerConnection.prototype.setRemoteDescription;
          window.stalledPeer=null;
          RTCPeerConnection.prototype.setRemoteDescription=function(...args){
            if (window.stalledPeer) return original.apply(this,args);
            window.stalledPeer=this;
            return new Promise(()=>{});
          };
        });
        await web(client);
        if (stall) {
          assert.equal(await client.evaluate(()=>window.stalledPeer?.signalingState),"closed");
          assert.equal((await pages[0].textContent("#output")).match(/Connected/g)?.length,4);
          console.log(engine,"stalled browser handshake recovered before dispatch");
        }
      }
    }
    console.log(engine,preset,c.transport,"OK");
  } catch (e) {
    for (const p of pages) {
      const traces=await p.evaluate(()=>window.__rtcPhases).catch(()=>null);
      if (traces?.length) console.error("RTC phases",JSON.stringify(traces));
    }
    console.error(engine,preset,c.transport,host?.log().slice(-850));
    throw e;
  } finally {
    await Promise.all(pages.map(p=>p.close()));
    host?.child.kill();
  }
}
async function checkNative(cwd,t) {
  const {servers}=await import("../examples/rendezvous/servers.mjs");
  assert.equal(Object.keys(servers).length,16);
  const failures=[];
  for(const [lang,{server}] of Object.entries(servers)) {
    await rm(join(cwd,".local-ci"),{recursive:true,force:true});
    const host=await listen(cwd,{DIRECT_LOCAL:"1",DIRECT_PORT:"0",RPC_TOKEN:"direct-test",
      DIRECT_CWD:process.cwd(),DIRECT_STDIO:JSON.stringify(server)});
    let client;
    try {
      client=await tab(host.base);
      await client.check("#direct");
      const root=join(cwd,".local-ci/direct");
      const [folder]=await readdir(root);
      await client.fill("#code",await readFile(join(root,folder,"message.txt"),"utf8"));
      await client.click("#dial");
      await client.waitForFunction(()=>document.getElementById("result").textContent.includes("connected"));
      await client.fill("#token","direct-test");
      for(const path of await client.locator("#method option").allTextContents()) {
        await client.selectOption("#method",path);
        const request={message:"hello",count:2};
        await client.fill("#body",JSON.stringify(/Bidi|ClientStream/.test(path)?[request,request]:request));
        await client.click("#start");
        await client.waitForFunction(()=>document.getElementById("stop").disabled);
        assert.match(await client.innerText("#status"),/ServerStream|Bidi/.test(path)?/^OK · 2 replies/:/^OK · 1 replies/);
        const values=(await client.innerText("#output")).trim().split("\n").map(JSON.parse);
        if(/ServerStream/.test(path)) assert.deepEqual(values.map(v=>v.index||0),[0,1]);
        else if(/ClientStream/.test(path)) assert.equal(values[0].message,"hello+hello");
        else assert.ok(values.every(v=>v.message.endsWith("hello")));
      }
      console.log("Generated direct",t,lang,"OK");
    } catch(err) {
      console.error("Failed",lang,err.message.slice(0,144),host.log().slice(-260));
      failures.push(lang);
    } finally {await client?.close();host.child.kill();}
  }
  assert.deepEqual(failures,[]);
}
async function companion() {
  const cwd=await generate("web","grpc-dc",async()=>{
    await page.check("#app-direct");
    await page.check("#app-handoff");
  });
  assert.equal((await config(cwd)).direct.handoff,true);
  const host=await listen(cwd,{DIRECT_LOCAL:"1",DIRECT_PORT:"0"});
  const client=await tab(host.base);
  try {
    await client.check("#direct");
    const root=join(cwd,".local-ci/direct");
    const [folder]=await readdir(root);
    const code=await readFile(join(root,folder,"message.txt"),"utf8");
    await client.fill("#code",code);
    assert.ok(await client.isVisible("#handoff"));
    if(process.env.DIRECT_ECHO_BIN) {
      const run=execFile(process.env.DIRECT_ECHO_BIN,[],{timeout:35000});
      const output=new Promise((resolve,reject)=>{
        let data="";
        run.stdout.on("data",d=>{data+=d;});
        run.once("error",reject);
        run.once("close",rc=>rc?reject(Error("Native probe exited "+rc)):resolve(data.trim()));
      });
      run.stdin.end(code+" -\n");
      assert.equal(await output,"ok");
      console.log(engine,"generated Direct Echo native client passed four modes");
    }
  } finally {
    await client.close();
    host.child.kill();
    await page.uncheck("#app-direct");
    assert.equal(await page.isChecked("#app-handoff"),false);
  }
}
async function direct(t) {
  const cwd=await generate("web",t,async()=>{
    await page.locator("#app-direct").evaluate(el=>el.closest("details").open=true);
    await page.check("#app-direct");
    assert.equal(await page.isDisabled("#app-handoff"),t!=="grpc-dc");
    assert.equal(await page.isChecked("#app-handoff"),false);
    await page.locator("#app-auth").evaluate(el=>el.closest("details").open=true);
    await page.fill("#app-seconds","90");
    await page.fill("#app-retries","1");
    await page.selectOption("#app-auth","token");
  });
  const settings=await config(cwd);
  assert.deepEqual(settings.direct,{seconds:90,retries:1,keep:true});
  const host=await listen(cwd,{DIRECT_LOCAL:engine==="firefox" && process.platform==="linux"?"lan":"1",DIRECT_PORT:"0",RPC_TOKEN:"direct-test"});
  const client=await tab(host.base);
  try {
    const signals=[];
    client.on("request",req=>{if(req.url().includes("/signal")) signals.push(req.url());});
    await client.check("#direct");
    assert.equal(await client.locator("#comparePorts").count(),1);
    const root=join(cwd,".local-ci/direct");
    const [folder]=await readdir(root);
    await client.setInputFiles("#photo",join(root,folder,"invite.png"));
    await client.click("#dial");
    await client.waitForFunction(()=>document.getElementById("result").textContent.includes("connected"));
    assert.equal(await client.isVisible("#handoff"),false);
    await client.click("#start");
    await client.waitForFunction(()=>document.getElementById("stop").disabled);
    assert.match(await client.textContent("#status"),/access token|unauthenticated/i);
    await client.fill("#token","direct-test");
    await web(client);
    await client.click("#cancel");
    await client.waitForFunction(()=>!document.getElementById("dial").disabled);
    assert.deepEqual(signals,[]);
    console.log(engine,"direct invitation",t,"authenticated four modes OK");
    if(process.env.DIRECT_MATRIX==="1") await checkNative(cwd,t);
  } catch(e) {console.error(host.log().slice(-500));throw e;}
  finally {
    await client.close();
    host.child.kill();
    await page.uncheck("#app-direct");
    await page.selectOption("#app-auth","none");
  }
}
async function suite() {
  for(const t of ["grpc-dc","connect-dc"]) await direct(t);
  await check("pair","connect-dc",undefined,{stall:true});
  await companion();
  await page.click("#app-example summary");
  await page.click("#app-test");
  await page.waitForFunction(()=>document.getElementById("app-status").textContent.includes("hello"));
  if (engine==="chromium") {
    for (const t of ["grpc","stdio","connect-stdio","local","connect-local","grpc-dc","connect-dc","connect"]) await check("native",t);
    const key=join(temp,"key.pem"),cert=join(temp,"cert.pem");
    await run("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1","-keyout",key,"-out",cert]);
    for (const t of ["grpc","connect"]) await check("native",t,{TLS_CERT:cert,TLS_KEY:key,NODE_EXTRA_CA_CERTS:cert});
    console.log("TLS gRPC, Connect and WebSocket OK");
  }
  for (const t of ["local","connect-local"]) await check("offline",t);
  for (const t of ["connect","grpc-web"]) await check("http",t);
  for (const t of ["grpc-dc","connect-dc"]) for (const preset of ["web","pair","reverse"]) await check(preset,t);
  const backend=await listen(await generate("listener"));
  await check("gateway",null,{UPSTREAM:backend.base});
  if (engine==="chromium") {
    await page.locator("#app-auth").evaluate(el=>el.closest("details").open=true);
    // A separate, protected listener, reached by a client-only ZIP from
    // another origin. The project never receives credentials at generation.
    const consumer=await listen(await generate("external",null,async()=>{
      await page.selectOption("#app-auth","token");
      await page.locator("#app-trace").setChecked(true,{force:true});
    }));
    const token="local-test-marker";
    const protectedDir=await generate("listener");
    const listener=await listen(protectedDir,{RPC_TOKEN:token,RPC_ORIGIN:consumer.base});
    const client=await tab(consumer.base);
    await client.fill("#url",listener.base);
    await client.click("#start");
    await client.waitForFunction(()=>document.getElementById("stop").disabled);
    assert.match(await client.textContent("#status"),/access token|unauthenticated/i);
    await client.fill("#token",token);
    await web(client);
    await client.close();
    const events=await (await fetch(listener.base+"/metrics")).json();
    assert.equal(events.length,5);
    assert.ok(events.every(e=>/^[a-f0-9]{32}$/.test(e.traceId)));
    assert.ok(!JSON.stringify(events).includes(token));
    assert.equal((await fetch(listener.base+"/handlers.mjs")).status,404);
    console.log("authenticated cross-origin client, server and trace events OK");
    await page.selectOption("#app-auth","none");
    await page.locator("#app-all").evaluate(el=>el.click());
    const all=await generate("offline");
    const manifest=JSON.parse(await readFile(join(all,"manifest.json"),"utf8"));
    assert.equal(manifest.languages.length,23);
    for (const id of manifest.languages) assert.ok(manifest.files.includes("gen/"+id+"/echo.connect.json"),id);
    await page.locator("#app-all").evaluate(el=>el.click());
    console.log("all SDK target bindings OK");
  }
  await page.fill("#editor",'syntax="proto3"; package supply; message Item { string label=1; } service Cart { rpc List(Item) returns (stream Item); } service Order { rpc Buy(Item) returns (Item); }');
  await page.waitForFunction(()=>document.getElementById("app-service").options.length===3);
  const custom=await generate("web",null,async()=>{
    await page.selectOption("#app-service","supply.Order");
    await page.check("#app-direct");
    assert.ok(await page.isDisabled("#app-handoff"));
    await page.check("#app-mobile");
    await page.fill("#app-request",'{"label":"coffee"}');
    await page.locator("#app-mirror").uncheck();
    await page.fill("#app-response",'{"label":"ordered"}');
  });
  assert.deepEqual(Object.keys((await config(custom)).requests),["/supply.Order/Buy"]);
  const samples=JSON.parse(await readFile(join(custom,"mobile-requests.json"),"utf8"));
  assert.deepEqual(samples,{"/supply.Order/Buy":[Buffer.from("\n\x06coffee").toString("base64")]});
  const customHost=await listen(custom);
  const customTab=await tab(customHost.base);
  assert.match(await customTab.inputValue("#body"),/coffee/);
  await customTab.click("#start");
  await customTab.waitForFunction(()=>document.getElementById("stop").disabled);
  assert.match(await customTab.textContent("#output"),/ordered/);
  await customTab.close();
  console.log(engine,"custom service, request and handler OK");
}
try {
  await page.goto(pageUrl+"?app=1&gen=js");
  await page.waitForFunction(()=>!document.getElementById("app-download").disabled);
  if (process.argv[3]==="--stress-pairs") {
    const rounds=Number(process.env.PAIR_ROUNDS??100);
    assert.ok(Number.isSafeInteger(rounds) && rounds>0,"PAIR_ROUNDS must be a positive integer");
    for (let i=1;i<=rounds;i++) {
      console.log("Connect pair",i,"of",rounds);
      await check("pair","connect-dc");
    }
  } else {
    await suite();
  }
} finally {
  for (const child of children) child.kill();
  await browser.close();
  server.close();
  if (process.env.KEEP_APPS) console.log("Saved",temp);
  else await rm(temp,{recursive:true,force:true});
}
