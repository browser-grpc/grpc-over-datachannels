// This file runs over SSH from a directory with Playwright installed.
// The local WebKit fixture exercises the same command channel.
import {createInterface} from "node:readline";
import {chromium,webkit} from "playwright";

const engine=process.argv[2]==="--local"?webkit:chromium;
const browser=await engine.launch();
try {
  const page=await browser.newPage();
  const lines=createInterface({input:process.stdin});
  console.log(JSON.stringify({ready:true}));
  let loaded=false;
  for await(const line of lines) {
    const {bundle,method,args}=JSON.parse(line);
    if(!loaded) {
      await page.evaluate(bundle);
      loaded=true;
      console.log(JSON.stringify({loaded}));
    } else {
      const value=await page.evaluate(([key,params])=>globalThis.cellTest[key](...params),[method,args]);
      console.log(JSON.stringify({value:value??null}));
    }
  }
} catch {
  // Avoid printing the bundle or SDP from a failed browser call.
  console.log(JSON.stringify({error:"Remote browser operation failed"}));
  process.exitCode=1;
} finally {
  await browser.close();
}
