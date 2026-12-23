// Verify the loader in a real browser against the exact exported assets.
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {launchBrowser,ROOT} from "./harness.mjs";
import {serveSite} from "./discovery-server.mjs";

const site=await serveSite(resolve(process.env.DISCOVERY_EXPORT||ROOT));
let browser;
try {
  browser=await launchBrowser(process.argv[2]||"chromium");
  const page=await browser.newPage();
  await page.goto(site.base);
  const name="assets/runtime/js/channel.js";
  let attempts=0;
  const target=site.base+"app/"+name;
  await page.route(target,route=>{
    attempts++;
    if(attempts===1)return route.fulfill({status:503});
    if(attempts===2)return route.fulfill({body:"truncated"});
    return route.continue();
  });
  const results=await page.evaluate(async name=>{
    const {asset}=await import("./app/download.mjs");
    const get=async()=> (await asset(name)).text();
    return [...await Promise.all([get(),get()]),await get()];
  },name);
  assert.equal(attempts,3);
  assert(results[0].length>100 && results.every(v=>v===results[0]));
  const bad="assets/runtime/js/codec.js";
  let failures=0;
  await page.route(site.base+"app/"+bad,r=>{failures++;return r.fulfill({body:"corrupt"});});
  const check=()=>page.evaluate(async name=>{
    const {asset}=await import("./app/download.mjs");
    return (await asset(name)).text();
  },bad);
  await assert.rejects(check,/checksum mismatch/);
  assert.equal(failures,3);
  await page.unroute(site.base+"app/"+bad);
  assert((await check()).length>100);
  // Test the LAN fallback under the same fixtures.
  const hashes=await page.evaluate(async()=>{
    const {sha256}=await import("./app/assets/sha256.js");
    const bytes=new Uint8Array([4,5,6]);
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    return [sha256(bytes),Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("")];
  });
  assert.equal(hashes[0],hashes[1]);
  console.log("Coalescing, retry, checksum failure, cache recovery and fallback OK");
}finally{await browser?.close();site.server.close();}
