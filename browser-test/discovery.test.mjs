// Test the actual generated pages, including a project prefix as on GitHub Pages.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { launchBrowser, MIME, ROOT } from "./harness.mjs";

const repo = resolve(process.env.DISCOVERY_EXPORT || ROOT);
const docs = resolve(repo, "docs");
const site = "https://browser-grpc.github.io/grpc-over-datachannels/";
const prefix = new URL(site).pathname;
const server = createServer(async (req,res) => {
  try {
    const path = new URL(req.url, site).pathname;
    const file = resolve(docs, path.slice(prefix.length) + (path.endsWith("/") ? "index.html" : ""));
    if (!path.startsWith(prefix) || !file.startsWith(docs + sep)) throw Error();
    const bytes = await readFile(file);
    res.writeHead(200, {"Content-Type": (MIME[extname(file)] || "application/octet-stream")}).end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port + prefix;
let browser;
try {
  browser = await launchBrowser(process.argv[2] || "chromium");
  const page = await browser.newPage({viewport:{width:375,height:812}});
  const paths = await page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("invalid sitemap");
    return [...doc.querySelectorAll("loc")].map(el => el.textContent);
  }, await readFile(resolve(docs, "sitemap.xml"), "utf8"));
  assert.equal(paths.length,new Set(paths).size);
  assert(paths.length >= 11 && paths.includes(site) && paths.includes(site+"app/"));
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
} finally {
  await browser?.close();
  server.close();
}
