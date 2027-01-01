import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {launchBrowser} from "./harness.mjs";

const root=mkdtempSync(join(tmpdir(),"dc-report-")),out=join(root,".local-ci/network");
const html=join(out,"dashboard/index.html");
const generate=()=>execFileSync(process.execPath,["scripts/network-report.mjs"],{cwd:root});
const browser=await launchBrowser("chromium");
try {
  mkdirSync(join(root,"scripts"));
  for(const file of ["network-report.mjs","network-dashboard.html"])
    cpSync(new URL("../scripts/"+file,import.meta.url),join(root,"scripts",file));
  generate();
  const page=await browser.newPage({viewport:{width:390,height:840}});
  await page.goto(pathToFileURL(html).href);
  assert.match(await page.innerText("#result"),/No completed runs/);
  for(const i of [1,2]) {
    const run=join(out,"runs","2026120"+i+"T024500Z-abc");
    mkdirSync(run,{recursive:true});
    const metric={medianMs:i,setupMs:50,payloadMbps:18,maxMs:10,private:"private-value"};
    writeFileSync(join(run,"exit"),String(i-1));
    writeFileSync(join(run,"commit"),String(i).repeat(40));
    writeFileSync(join(run,"stages"),"faults pass\ntun pass\ninvitations pass\nprivate-value fail\n");
    writeFileSync(join(run,"paths.jsonl"),JSON.stringify({scope:"fixture",mode:"tcp",metrics:[metric,metric]})+"\n");
    writeFileSync(join(run,"faults.log"),"private-value\nRPC recovery tls 8201ms\n");
    const row=JSON.stringify({scope:"relay",mode:"udp",metrics:[metric,metric]});
    writeFileSync(join(run,"topology.log"),"Topology wan "+row+"\nTopology subscriber "+row+"\nTopology wan {broken}\n");
    const native={placement:"paired relay",transport:"tls",rpcModes:4,totalMs:2000,secret:"private-value"};
    writeFileSync(join(run,"native.jsonl"),[native,{...native,withdrawMs:110,readvertiseMs:1400,totalMs:3520},
      {...native,placement:"private-value"}].map(data=>JSON.stringify(data)).join("\n"));
  }
  generate();
  assert.ok(readFileSync(html,"utf8").includes("invitations pass"));
  assert.ok(!readFileSync(html,"utf8").includes("private-value"));
  await page.reload();
  assert.equal(await page.innerText("#result"),"Failed");
  await page.selectOption("#field","medianMs");
  assert.match(await page.innerText("#trend"),/100.0%/);
  await page.locator("#bars button").first().click();
  assert.equal(await page.innerText("#result"),"Passed");
  assert.match(await page.innerText("#stages"),/tun pass/);
  await page.selectOption("#path","carrier reset · TLS");
  assert.match(await page.innerText("#trend"),/8201/);
  for(const path of ["isolated WAN · UDP","tunneled NAT · UDP"]) {
    await page.selectOption("#path",path);
    await page.selectOption("#field","medianMs");
    assert.match(await page.innerText("#trend"),/100.0%/);
  }
  await page.selectOption("#path","native · paired relay · TLS");
  assert.match(await page.innerText("#trend"),/2000/);
  await page.selectOption("#path","relay restart · paired relay · TLS");
  assert.match(await page.innerText("#trend"),/3520/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  console.log("Dashboard passed empty, failure, trend, mobile width and log privacy checks");
} finally {
  await browser.close();
  rmSync(root,{recursive:true,force:true});
}
