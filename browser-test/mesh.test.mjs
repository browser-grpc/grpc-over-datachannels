import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {launchBrowser} from "./harness.mjs";
import {configuration,openMesh} from "../examples/mesh/config.mjs";
import {dashboard} from "../examples/mesh/main.mjs";

const root=await mkdtemp(join(tmpdir(),"mesh-qr-"));
const nodes=[],pages=[];
const browser=await launchBrowser(process.argv[2]||"chromium");
try {
  for(const name of ["a","b"]) {
    const c=configuration({GRPC_DC_MESH_ENABLED:"1",GRPC_DC_MESH_ADVERTISE:"1",
      GRPC_DC_MESH_STATE:join(root,name),GRPC_DC_MESH_QR:"1",GRPC_DC_MESH_PORT:"0"});
    const mesh=await openMesh(c,false);
    await mesh.tick();
    const ui=await dashboard(mesh);
    nodes.push({mesh,ui});
    const p=await browser.newPage();
    p.setDefaultTimeout(10000);
    p.on("pageerror",e=>console.log(e.message));
    await p.goto(ui.origin);
    await p.waitForSelector("#show");
    pages.push(p);
    assert.equal((await fetch(ui.origin+"/join",{method:"POST",headers:{origin:"https://example.org"}})).status,400);
  }
  for(const i of [0,1]) {
    const from=pages[i],to=pages[1-i];
    await from.click("#show");
    await from.waitForSelector("#qr");
    const data=await from.getAttribute("#qr","src");
    await to.setInputFiles("#scan",{name:"contact.png",mimeType:"image/png",
      buffer:Buffer.from(data.split(",")[1],"base64")});
    await to.waitForFunction(()=>document.querySelector("#input").value.startsWith("grpc-dc://join/"));
    assert.equal(await from.inputValue("#code"),await to.inputValue("#input"));
    await to.click("#inspect");
    await to.waitForFunction(()=>!document.querySelector("#join").disabled);
    assert.match(await to.textContent("#review"),/bootstrap only/);
    await to.click("#join");
    await to.waitForFunction(()=>document.querySelector("#message").textContent.includes("accepted"));
  }
  for(const {mesh} of nodes) {
    await mesh.tick();
    assert.equal(mesh.state,"online");
  }
  await pages[0].click("#show");
  await pages[0].waitForFunction(()=>document.querySelector("#expiry").textContent.includes("Verified"));
  const a=nodes[0].mesh, b=nodes[1].mesh;
  const third=await openMesh({...a.c,dir:join(root,"third")},false);
  try {
    await third.tick();
    await third.join(b.invitation());
    await b.join(third.invitation());
    await third.tick();
    await b.join(third.invitation());
    await a.exchange(a.dir.active.get(b.dir.s.id),false);
    await pages[0].waitForSelector("#referrals button");
    assert.equal(a.dir.active.has(third.dir.s.id),false);
    await pages[0].click("#referrals button");
    await pages[0].waitForSelector("#suggestions",{state:"hidden"});
    assert.equal(a.dir.active.get(third.dir.s.id).r.tcp,third.verified.tcp);
  } finally {await third.close();}
  const page=pages[0];
  await page.fill("#filter",b.dir.s.id);
  await page.waitForFunction(()=>document.querySelectorAll("#graph g").length===2);
  await page.locator("#graph g").last().click();
  assert.match(await page.textContent("#detail"),/Round trip/);
  assert.ok((await page.textContent("#detail")).includes(b.dir.s.id));
  await page.setViewportSize({width:390,height:820});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.click("details:has(#settings) summary");
  await pages[0].fill("#threshold","4");
  await pages[0].click("#settings button");
  await pages[0].waitForFunction(()=>document.querySelector("#message").textContent.includes("applied"));
  assert.equal(nodes[0].mesh.c.threshold,4);
  await page.waitForFunction(()=>document.querySelector("#history").textContent.includes("Reset reachability"));
  console.log("QR round trip, pairing, fresh witness, referral approval, topology and history OK");
} finally {
  await browser.close();
  for(const {mesh,ui} of nodes) {ui.close(); await mesh.close();}
  await rm(root,{recursive:true,force:true});
}
