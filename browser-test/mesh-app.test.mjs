// A real browser learns a working mesh address over the first RPC channel,
// then carries the signed record to an unrelated, orphaned server.
import {launchBrowser,startStaticServer} from "./harness.mjs";
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {mkdtemp,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomBytes} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import https from "node:https";
import {once} from "node:events";
import {openMesh,configuration} from "../examples/mesh/config.mjs";
const secret=randomBytes(32).toString("hex"),token=randomBytes(16).toString("hex");
const root=await mkdtemp(join(tmpdir(),"mesh-app-"));
const {server,pageUrl}=await startStaticServer((process.env.RPC_APP || "webapp")+"/index.html");
const browser=await launchBrowser(process.argv[2]||"chromium");
const builder=await browser.newPage();
const workers=[];
const base={GRPC_DC_MESH_ENABLED:"1",GRPC_DC_MESH_PORT:"0",GRPC_DC_MESH_ADVERTISE:"1",
  GRPC_DC_MESH_PRIVACY:"private",GRPC_DC_MESH_SECRET:secret,GRPC_DC_MESH_QR:"1",
  GRPC_DC_MESH_STATE:join(root,"seed"),GRPC_DC_MESH_HEARTBEAT:"1",GRPC_DC_MESH_VERIFY_INTERVAL:"2"};
const seed=await openMesh(configuration(base),false);
await seed.tick();
async function launch(dir,name,env) {
  const p=spawn(process.execPath,["start.mjs"],{cwd:dir,env:{...process.env,...base,
    GRPC_DC_MESH_STATE:join(root,name),PORT:"0",RPC_TOKEN:token,...env}});
  workers.push(p);
  let log="",err="";
  p.stdout.on("data",s=>log+=s);
  p.stderr.on("data",s=>err+=s);
  for(let i=0;i<100;i++) {
    const dashboard=log.match(/Mesh dashboard (\S+)/)?.[1];
    const url=log.match(/Listening (\S+)/)?.[1];
    if(url && dashboard) return {url,dashboard,status:async()=>await (await fetch(dashboard+"/status")).json()};
    if(p.exitCode!==null) break;
    await delay(100);
  }
  throw Error("Start failed "+err.slice(-400));
}
async function online(host) {
  for(let i=0;i<80;i++) {
    if((await host.status()).state==="online") return;
    await delay(100);
  }
  throw Error("No mesh recovery "+JSON.stringify(await host.status()));
}
try {
  await builder.goto(pageUrl+"?app=1&gen=js");
  await builder.waitForFunction(()=>!document.querySelector("#app-download").disabled);
  for(const id of ["app-auth","app-mesh"]) await builder.locator("#"+id).evaluate(el=>el.closest("details").open=true);
  await builder.selectOption("#app-auth","token");
  await builder.check("#app-mesh");
  await builder.check("#app-mesh-advertise");
  await builder.fill("#app-mesh-maxPeers","512");
  await builder.fill("#app-mesh-syncLimit","90");
  await builder.selectOption("#app-mesh-transport","auto");
  await builder.check("#app-mesh-clientAssist");
  await builder.selectOption("#app-mesh-privacy","private");
  for(const transport of ["grpc-dc","connect-dc"]) {
    await builder.selectOption("#app-transport",transport);
    const ready=builder.waitForEvent("download",{timeout:10000});
    await builder.click("#app-download");
    const zip=await ready.catch(async e=>{console.log(await builder.textContent("#app-status"));throw e;});
    const dir=join(root,transport);
    execFileSync("unzip",["-oq",await zip.path(),"-d",dir]);
    const config=JSON.parse(await readFile(join(dir,"app.json")));
    assert.equal(config.mesh.clientAssist,1);
    assert.equal(config.mesh.incremental,1);
    assert.equal(config.mesh.maxPeers,512);
    assert.equal(config.mesh.syncLimit,90);
    assert.equal(config.mesh.transport,"auto");
    const readme=await readFile(join(dir,"README.md"),"utf8");
    assert.match(readme,/Run node start[.]mjs[^]*mesh dashboard URL[^]*one trusted seed/);
    const file=join(root,"bootstrap");
    await writeFile(file,seed.invitation());
    const a=await launch(dir,transport+"a",{GRPC_DC_MESH_SEEDS:file});
    await online(a);
    const b=await launch(dir,transport+"b",{RPC_ORIGIN:a.url});
    assert.notEqual((await b.status()).state,"online");
    const page=await browser.newPage();
    page.setDefaultTimeout(17000);
    await page.goto(a.url);
    await page.waitForFunction(()=>document.querySelector("#status").textContent==="Ready");
    await page.click("summary");
    await page.check("#assist");
    await page.fill("#token",token);
    for(const url of [a.url,b.url]) {
      await page.fill("#url",url);
      await page.click("#start");
      await page.waitForFunction(()=>document.querySelector("#stop").disabled);
      assert.match(await page.textContent("#status"),/^OK.*[1-9]\d* mesh records/);
    }
    await online(b);
    const aId=(await a.status()).id;
    assert.ok((await b.status()).contacts.some(x=>x.id===aId));

    await page.close();
    console.log(transport,"browser assisted rejoin OK");
  }
  await builder.selectOption("#app-transport","connect");
  await builder.check("#app-mesh-rpc");
  const download=builder.waitForEvent("download");
  await builder.click("#app-download");
  const dir=join(root,"connect");
  execFileSync("unzip",["-oq",await (await download).path(),"-d",dir]);
  const file=join(root,"bootstrap"),key=join(root,"key.pem"),cert=join(root,"cert.pem");
  await writeFile(file,seed.invitation());
  execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
    "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
    "-keyout",key,"-out",cert],{stdio:"ignore"});
  const app=await launch(dir,"secure",{GRPC_DC_MESH_SEEDS:file,GRPC_DC_MESH_CERT:cert,GRPC_DC_MESH_KEY:key});
  await online(app);
  const {endpoints,rpc}=await app.status();
  assert.equal(rpc,"connect");
  const ca=await readFile(cert);
  function call(path,auth) {
    return new Promise((resolve,reject)=>{
      const req=https.request("https://"+endpoints.tcp+path,{ca,ALPNProtocols:["http/1.1"],method:"POST",
        headers:{"content-type":"application/json",authorization:"Bearer "+auth}},res=>{
        let out="";
        res.on("data",s=>out+=s);
        res.on("end",()=>resolve([res.statusCode,out]));
      });
      req.on("error",reject);
      req.end(JSON.stringify({message:"mesh-test"}));
    });
  }
  assert.equal((await call("/metrics",token))[0],403);
  assert.equal((await call("/echo.Echo/Unary","wrong"))[0],401);
  const [code,reply]=await call("/echo.Echo/Unary",token);
  assert.equal(code,200);
  assert.equal(JSON.parse(reply).message,"mesh-test");
  console.log("Verified TLS Connect listener with authentication and isolated metrics OK");
  await builder.selectOption("#app-mesh-relay","auto");
  await builder.check("#app-mesh-pool");
  await builder.check("#app-mesh-reconnect");
  const ready=builder.waitForEvent("download",{timeout:12000});
  await builder.click("#app-download");
  const kit=join(root,"pool");
  execFileSync("unzip",["-oq",await (await ready).path(),"-d",kit]);
  const plan=JSON.parse(await readFile(join(kit,"app.json")));
  assert.equal(plan.mesh.pool,1);
  assert.equal(plan.mesh.reconnect,1);
  for(const name of ["examples/mesh/follow.mjs","examples/mesh/providers.mjs",
    "webrtc/rust/src/bin/dc-relay.rs","webrtc/rust/examples/direct_sidecar.rs"]) await readFile(join(kit,name));
  console.log("Downloaded pool, Direct reconnect and paired relay sources OK");
} finally {
  await browser.close();
  await Promise.all(workers.filter(p=>p.exitCode===null).map(async p=>{p.kill();await once(p,"exit");}));
  server.close();
  await seed.close();
  await rm(root,{recursive:true,force:true});
}
