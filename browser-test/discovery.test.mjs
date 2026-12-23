// Test the actual generated pages, including a project prefix as on GitHub Pages.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { serveSite } from "./discovery-server.mjs";
import { resolve } from "node:path";
import { launchBrowser, ROOT } from "./harness.mjs";

const repo = resolve(process.env.DISCOVERY_EXPORT || ROOT);
const {server,base,docs,site,prefix} = await serveSite(repo);
let browser;
try {
  browser = await launchBrowser(process.argv[2] || "chromium");
  const page = await browser.newPage({viewport:{width:375,height:812}});
  page.on("pageerror",err=>console.error(err));
  page.on("console",msg=>{if(msg.type()==="error")console.error(msg.text())});
  const paths = await page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("invalid sitemap");
    return [...doc.querySelectorAll("loc")].map(el => el.textContent);
  }, await readFile(resolve(docs, "sitemap.xml"), "utf8"));
  assert.equal(paths.length,new Set(paths).size);
  assert(paths.length >= 28 && paths.includes(site) && paths.includes(site+"app/"));
  assert.equal(paths.filter(x=>x.startsWith(site+"examples/")).length,16);
  const seen = new Set();
  const staticPage = await browser.newPage({javaScriptEnabled:false});
  for (const url of paths) {
    assert(url.startsWith(site) && !/[?#]/.test(url), url);
    const response = await staticPage.goto(base + url.slice(site.length));
    assert.equal(response.status(),200,url);
    const info = await staticPage.evaluate(() => ({
      title:document.title, description:document.querySelector("meta[name=description]")?.content,
      canonical:[...document.querySelectorAll("link[rel=canonical]")].map(e=>e.href),
      heading:document.querySelector("h1")?.textContent,
      ld:JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent),
      links:[...document.querySelectorAll("a[href],link[href],script[src],img[src]")].map(e=>e.href||e.src),
    }));
    assert.deepEqual(info.canonical,[url]);
    assert(info.heading && info.title.includes("grpc-dc"), url);
    assert.equal(info.ld["@context"], "https://schema.org");
    assert(info.ld["@type"] && info.ld.name);
    assert.equal(info.ld.url,url);
    for(const value of [info.title,info.description]) {
      assert(value && !seen.has(value),url+" duplicate or missing metadata");
      seen.add(value);
    }
    for (const link of info.links) {
      const target = new URL(link);
      let file;
      if (target.origin===new URL(base).origin || target.origin===new URL(site).origin) {
        assert(target.pathname.startsWith(prefix),link);
        file = resolve(docs,target.pathname.slice(prefix.length) + (target.pathname.endsWith("/")?"index.html":""));
      } else if (link.startsWith("https://github.com/browser-grpc/grpc-over-datachannels/blob/main/")) {
        file=resolve(repo,target.pathname.split("/blob/main/")[1]);
      }
      if (file) await readFile(file);
    }
    if (url === site+"app/" || url === site+"gallery.html") continue;
    assert(info.links.includes(base+"demo.mjs"),url);
    if (url.startsWith(site+"examples/")) {
      const id = url.split("/").at(-2);
      assert(info.links.includes(base+"app/#schema=echo&lang="+id),url);
      assert((await staticPage.locator(".source").innerText()).length>100);
    }
    await page.goto(base+url.slice(site.length));
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),url);
    await page.locator("#try button:enabled").waitFor();
    await page.click("#try button");
    await page.waitForFunction(()=>!document.querySelector("#try fieldset").disabled);
    assert.equal(await page.locator(".state").innerText(),"RPC complete",url);
    if(process.env.DISCOVERY_SCREEN && url===site)
      await page.screenshot({path:process.env.DISCOVERY_SCREEN+"/mobile.png",fullPage:true});
  }
  console.log(paths.length,"static pages verified");
  await page.setViewportSize({width:1300,height:930});
  await page.goto(base);
  if(process.env.DISCOVERY_SCREEN) await page.screenshot({path:process.env.DISCOVERY_SCREEN+"/home.png"});
  for (const transport of ["grpc","connect"]) {
    await page.selectOption("select[name=protocol]", transport);
    for(const [mode,want] of Object.entries({
      unary:["echo: hello"], server:["hello #0","hello #1","hello #2"],
      client:["hello + world"], bidi:["echo: hello","echo: world"],
    })) {
      await page.selectOption("select[name=mode]", mode);
      await page.click("#try button");
      await page.waitForFunction(()=>!document.querySelector("#try fieldset").disabled);
      const text=await page.locator("#try output").innerText();
      assert.deepEqual(text.split("\n").filter(l=>l.startsWith("←")).map(l=>l.slice(1).trim()),want,transport+" "+mode+" "+text);
      console.log(transport,mode,"OK");
    }
  }
  await page.goto(base+"compare/");
  for (const transport of ["grpc-web","connect-http"]) {
    await page.selectOption("#try select[name=protocol]", transport);
    assert.equal(await page.locator("#try select[name=mode] option:disabled").count(),2);
    for (const mode of ["unary","server"]) {
      await page.selectOption("#try select[name=mode]", mode);
      await page.click("#try button");
      await page.waitForFunction(()=>!document.querySelector("#try fieldset").disabled);
      const replies=(await page.locator("#try output").innerText()).split("\n").filter(x=>x.startsWith("←"));
      assert.deepEqual(replies.map(x=>x.slice(1).trim()),mode==="unary"?["echo: hello"]:["hello #0","hello #1","hello #2"]);
    }
    console.log(transport,"OK");
  }
  await page.selectOption("#try select[name=protocol]", "connect");
  await page.selectOption("#try select[name=mode]", "bidi");
  const snippet=await page.locator("#snippet").textContent();
  await page.setContent(snippet);
  const frame=page.frameLocator("iframe");
  await frame.locator("#try button:enabled").click({timeout:7000});
  await frame.getByText("RPC complete").waitFor({timeout:15000});
  assert.match(await frame.locator("output").innerText(),/echo: world/);
  console.log("sandboxed embed OK");
  await page.goto(base+"benchmarks/");
  assert.equal(await page.locator("#sample tbody tr").count(),8);
  await page.click("#measure");
  await page.waitForFunction(()=>!document.querySelector("#measure").disabled);
  assert.equal(await page.locator("#results tbody tr").count(),8);
  console.log("in-tab benchmark OK");
} finally {
  await browser?.close();
  server.close();
}
