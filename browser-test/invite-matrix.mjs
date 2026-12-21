import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {buildClient} from "./build-invite.mjs";
import {launchBrowser} from "./harness.mjs";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {servers} from "../examples/rendezvous/servers.mjs";

const out=mkdtempSync(join(tmpdir(),"invite-matrix-"));
const browser=await launchBrowser("chromium");
const failed=[];
try {
  const path=await buildClient(out);
  const page=await browser.newPage();
  await page.goto(pathToFileURL(path).href);
  const langs=Object.keys(servers);
  if(langs.length!==16) throw Error("Incomplete generator output");
  for(const language of langs) {
    let server;
    try {
      server=await start({out,language,address:"127.0.0.1",fixture:true});
      await page.fill("#code",readFileSync(join(server.dir,"message.txt"),"utf8"));
      await page.click("#dial");
      await page.waitForFunction(()=>!document.querySelector("#dial").disabled,null,{timeout:30000});
      if(!(await page.innerText("#result")).includes("4 RPC modes passed")) throw Error("Echo failed");
      console.log(language,"passed four RPC modes");
    } catch(error) {failed.push(language);console.error(language,error.message.slice(0,100));}
    finally {await server?.close();}
  }
  if(failed.length) throw Error("Failed languages: "+failed.join(", "));
} finally {
  await browser.close();
  rmSync(out,{recursive:true,force:true});
}
