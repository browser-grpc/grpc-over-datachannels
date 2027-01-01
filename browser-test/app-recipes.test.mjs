import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {browserTargets} from "./runtime-targets.generated.mjs";
import {launchBrowser,startStaticServer} from "./harness.mjs";

const run=promisify(execFile);
const {server,pageUrl}=await startStaticServer((process.env.RPC_APP || "webapp")+"/index.html");
const browser=await launchBrowser(process.argv[2] || "chromium");
const root=await mkdtemp(join(process.argv[3] || tmpdir(),"examples "));
const page=await browser.newPage();
const node=(cwd,file)=>run(process.execPath,[file],{cwd,timeout:30000});
console.log(root);
try {
  await page.goto(pageUrl+"?app=1&gen=js");
  await page.waitForSelector("#kit-project option",{state:"attached"});
  assert.equal(await page.locator("#kit-client option").count(),16);
  const ids=await page.locator("#kit-project option").evaluateAll(options=>options.map(o=>o.value));
  assert.equal(ids.length,17);
  for (const id of [...ids,"native"]) {
    await page.selectOption("#kit-project",id);
    if (id==="browser" && await page.isDisabled("#kit-download")) {
      if (process.env.REQUIRE_BROWSER_KIT) assert.fail("Missing browser kit");
      console.log("Browser examples unavailable in this build");
      continue;
    }
    const compiled=id==="native" && await page.inputValue("#kit-client")==="go";
    const ready=page.waitForEvent("download",{timeout:20000});
    await page.click("#kit-download");
    const zip=await ready.catch(async e=>{console.log(await page.textContent("#kit-feedback"));throw e;});
    const cwd=join(root,compiled?"compiled":id);
    const {stdout}=await run("unzip",["-Z1",await zip.path()]);
    assert.doesNotMatch(stdout,/\.rkt\b|node_modules\/|[.]pem\b|[.]sqlite|[.]env\b/);
    await run("unzip",["-oq",await zip.path(),"-d",cwd]);
    assert.ok((await readFile(join(cwd,"README.md"),"utf8")).includes((await page.textContent("#kit-commands")).replaceAll("\n","\n    ")));
    if (compiled) {
      for (const file of ["scripts/build-connect-cores.sh","crates/dc-sctp-ffi/include/grpcdc_sctp.h",
        "zig/tests/main.zig","apps/connect-edge/testdata/echo.connect.json"]) await readFile(join(cwd,file));
      assert.deepEqual(JSON.parse(await readFile(join(cwd,"pair.json"),"utf8")),{client:"go",server:"zig",protocol:"connect"});
    } else if (id==="native") {
      assert.match((await node(cwd,"run.mjs")).stdout,/passed 1 \/ 1/);
      await page.selectOption("#kit-client","go");
      await page.selectOption("#kit-server","zig");
      await page.selectOption("#kit-protocol","connect");
    }
    if (id==="mesh") await run(process.execPath,["--input-type=module","-e",'import "./examples/mesh/main.mjs"'],{cwd});
    if (id==="events") {
      const {stdout} = await node(cwd,"js/examples/eventbus_demo.js");
      assert.match(stdout,/subscriber got: #1 order-1, #3 order-2/);
      assert.match(stdout,/"published":3,"subscribers":0,"dropped":0/);
    }
    if (id==="tracing") for (const file of ["multiservice","otlp"]) await node(cwd,"examples/tracing/"+file+".mjs");
    if (id==="browser") {
      const files = new Set(["wasm/python/echo.py","browser-test/echo_go_server.wasm",
        "browser-test/worker-mailbox.mjs","browser-test/java_gen/echo.js",
        "browser-test/worker-fixture.generated.mjs","browser-test/rtc-fixtures.generated.mjs"]);
      for (const [, , client, , server] of browserTargets)
        for (const name of [client,server]) files.add("browser-test/" + name.split("?")[0]);
      for (const file of files) await readFile(join(cwd,file));
    }
    console.log(id,"OK");
  }
} finally {
  await browser.close();
  server.close();
  if (!process.argv[3]) await rm(root,{recursive:true,force:true});
}
