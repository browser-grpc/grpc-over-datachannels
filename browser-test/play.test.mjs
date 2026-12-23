// Functional tests for published pages and the standalone, offline projects.
import {execFileSync,spawn} from "node:child_process";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import assert from "node:assert/strict";
import {launchBrowser,ROOT} from "./harness.mjs";
import {serveSite} from "./discovery-server.mjs";

const engine=process.argv[2]||"chromium";
const site=await serveSite(resolve(process.env.DISCOVERY_EXPORT||ROOT));
const folder=await mkdtemp(join(tmpdir(),"dc-play-"));
const errors=[];
let browser;
async function ready(page){
  page.setDefaultTimeout(12000);
  page.on("pageerror",error=>errors.push(error.message));
  await page.locator("#status").filter({hasText:/^Connected$/}).waitFor();
}
const panel=(p,role)=>p.locator('[data-peer="'+role+'"]');
async function exercise(id,a,b){
  if(id==="chat"){
    for (const [from,to,text] of [[a,b,"<b>hello</b>"],[b,a,"received ✓"]]){
      await from.locator("input").fill(text);
      await from.locator("button").click();
      await to.locator("li").filter({hasText:text}).waitFor();
    }
    assert.equal(await b.locator("li b").count(),0);
  }
  if(id==="game"){
    for (const [p,i] of [[a,0],[b,4],[a,1],[b,5],[a,2]]) await p.locator(".grid button").nth(i).click();
    for(const p of [a,b]){
      await p.getByText("A wins").waitFor();
      assert.equal(await p.locator(".grid button:disabled").count(),16);
    }
  }
  if(id==="files"){
    const buffer=Buffer.alloc(39291);
    for(let i=0;i<buffer.length;i++)buffer[i]=i%251;
    await a.locator("input").setInputFiles({name:"data.bin",mimeType:"application/octet-stream",buffer});
    await a.locator("button").click();
    await a.getByText("Verified "+buffer.length+" bytes").waitFor();
    const [file]=await Promise.all([b.page().waitForEvent("download"),b.locator("a").click()]);
    assert.deepEqual(await readFile(await file.path()),buffer);
    await file.delete();
  }
  if(id==="editor"){
    await b.page().bringToFront();
    await b.locator("textarea").fill("local draft");
    await a.page().bringToFront();
    await a.locator("textarea").fill("first");
    await a.getByText("Publish").click();
    await b.page().bringToFront();
    await b.getByText(/New revision/).waitFor();
    await b.getByText("Publish").click();
    await b.getByText(/Conflict/).waitFor();
    assert.equal(await b.locator("textarea").inputValue(),"local draft");
    await b.getByText("Load shared text").click();
    assert.equal(await b.locator("textarea").inputValue(),"first");
    await b.locator("textarea").fill("second");
    await b.getByText("Publish").click();
    await a.getByText(/Revision 2/).waitFor();
    assert.equal(await a.locator("textarea").inputValue(),"second");
  }
}
try {
  browser=await launchBrowser(engine);
  const page=await browser.newPage();
  for(const id of ["chat","game","files","editor"]){
    await page.goto(site.base+"play/"+id+"/");
    await ready(page);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await exercise(id,panel(page,"A"),panel(page,"B"));
    const [popup]=await Promise.all([page.waitForEvent("popup"),page.locator("#split").click()]);
    await Promise.all([ready(page),ready(popup)]);
    await exercise(id,panel(page,"A"),panel(popup,"B"));
    await popup.close();
    const [download]=await Promise.all([page.waitForEvent("download"),page.locator(".download").click()]);
    const dir=join(folder,id);
    // Only extract the locally generated archive, never a remote download.
    execFileSync("unzip",["-q",await download.path(),"-d",dir]);
    const child=spawn(process.execPath,["start.mjs"],{cwd:dir,env:{...process.env,PORT:"0"}});
    try {
      const [line]=await once(child.stdout,"data");
      const url=String(line).trim().split(" ").at(-1);
      assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
      await page.goto(url);
      await ready(page);
      await exercise(id,panel(page,"A"),panel(page,"B"));
    }finally{child.kill();await download.delete();}
    console.log(engine,id,"local pair, split tabs and extracted ZIP OK");
  }
  assert.deepEqual(errors,[]);
}finally{
  await browser?.close();
  site.server.close();
  await rm(folder,{recursive:true,force:true});
}
