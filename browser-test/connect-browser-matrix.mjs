// Each page loads a real generated endpoint. Node relays complete mux frames
// over two SCTP connections, without decoding application payloads.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, startStaticServer } from "./harness.mjs";
import { nativePeer, endpoints, buildNative } from "../js/test/connect-native.mjs";
import { Peer } from "../webrtc/js/peer.js";
import { connectFrameChannel, MuxFlag } from "../js/src/connectmux.js";

import { pages, verify } from "./connect-pages.mjs";

const engine = process.env.CONNECT_BROWSER || "chromium";
const binding = readFileSync(process.env.CONNECT_BINDING);
// Serve the generated binding with the page. Playwright routing would
// intercept every worker fetch and disable the HTTP cache for the page.
const fixtures = new Map([["browser-test/echo.connect.json",binding]]);
const {server, pageUrl} = await startStaticServer("browser-test", {isolated: true, fixtures});
const browser = await launchBrowser(engine, {extraArgs: ["--enable-features=SharedArrayBuffer"]});

async function endpoint(lang, role, cleanup, attempt) {
  if (lang.startsWith("native/")) return nativePeer(lang.slice(7), role, cleanup);
  const page = await browser.newPage();
  cleanup.push(() => page.close());
  page.on("pageerror", e => console.error(lang, role, e.message));
  page.on("requestfailed", request => {
    const url = new URL(request.url());
    const error = request.failure()?.errorText;
    console.error(lang, role, url.pathname, error);
    if (!attempt.sent && error === "net::ERR_NETWORK_CHANGED" &&
        request.method() === "GET" && url.origin === new URL(pageUrl).origin) {
      attempt.networkChanged = true;
    }
  });
  const path = pages[lang][role === "client" ? 0 : 1];
  await page.goto(pageUrl + "/" + path + "?transport=connect&lang=" + lang + "&role=" + role);
  await page.waitForFunction(() => window.__offer || window.__wasmError);
  const offer = await page.evaluate(() => window.__offer);
  if (!offer) throw Error(await page.evaluate(() => String(window.__wasmError)));
  const peer = await Peer.create();
  cleanup.push(() => peer.close());
  const answer = peer.handleOffer(offer);
  await page.evaluate(sdp => window.__acceptAnswer(sdp), answer);
  const connected = await peer.connect();
  const dc = await new Promise(resolve => connected.onchannel = resolve);
  if (dc.readyState !== "open") await new Promise(resolve => dc.addEventListener("open", resolve, {once: true}));
  return { frames: connectFrameChannel(dc), run: () => page.evaluate(async role => {
    try {
      return role === "server" ? await window.__runServer() : await (window.__runWasm ?? window.__runDart)();
    } catch (err) {
      throw Error(err?.message ?? String(err));
    }
  }, role) };
}

async function check(client, server, cleanup, attempt) {
  const [a, b] = await Promise.all([
    endpoint(client, "client", cleanup, attempt), endpoint(server, "server", cleanup, attempt),
  ]);
  const paths = new Set();
  a.frames.onMessage(data => {
    attempt.sent = true;
    if (data[4] === MuxFlag.Headers) {
      paths.add(JSON.parse(new TextDecoder().decode(data.subarray(9)))[":path"]);
    }
    b.frames.send(data);
  });
  b.frames.onMessage(data => a.frames.send(data));
  await b.run();
  const out = await a.run();
  verify(out, client);
  for (const mode of ["Unary", "ServerStream", "ClientStream", "Bidi"]) {
    assert.ok(paths.has("/echo.Echo/" + mode), "missing Connect method " + mode);
  }
  return out;
}

const results = [];
function select(value) {
  const all = Object.keys(pages);
  if (process.env.CONNECT_MIXED === "1") all.push(...Object.keys(endpoints).map(name => "native/" + name));
  const langs = value ? value.split(",") : all;
  for (const lang of langs) if (!all.includes(lang)) throw Error("unknown matrix language " + lang);
  return langs;
}
const pairs = select(process.env.MATRIX_CLIENTS).flatMap(client =>
  select(process.env.MATRIX_SERVERS).map(server => [client, server]))
  .filter(([a, b]) => !a.startsWith("native/") || !b.startsWith("native/"));
if (!pairs.length) throw Error("select at least one browser endpoint");
buildNative(pairs.flat().filter(name => name.startsWith("native/")).map(name => name.slice(7)));
async function runPairs() {
  while (pairs.length) {
    const [client, server, retry] = pairs.shift();
    const attempt = {};
    const cleanup = [];
    let timer;
    const row = {client, server, engine, ok: false};
    if (retry) row.assetReload = retry;
    try {
      row.output = await Promise.race([check(client, server, cleanup, attempt), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("pair timed out")), 30000);
      })]);
      row.ok = true;
    } catch (err) {
      row.error = String(err);
    } finally {
      clearTimeout(timer);
      const closed = await Promise.allSettled(cleanup.map(close => close()));
      for (const result of closed) if (result.status === "rejected") {
        row.ok = false;
        row.error = [row.error, String(result.reason)].filter(Boolean).join(" ");
        attempt.cleanupFailed = true;
      }
    }
    // Chromium may drop even loopback GETs when a host interface changes.
    // Reload once only during bootstrap. Never replay an RPC or a cleanup failure.
    if (!row.ok && !retry && attempt.networkChanged && !attempt.sent && !attempt.cleanupFailed) {
      console.warn(engine, client, "->", server, "reloading after network change before first frame", row.error);
      pairs.push([client, server, "ERR_NETWORK_CHANGED"]);
      continue;
    }
    if (!row.ok) process.exitCode = 1;
    results.push(row);
    console.log(engine, client, "->", server, row.ok ? "OK" : row.error);
  }
}
try {
  await Promise.all(Array.from({length: 3}, runPairs));
} finally {
  server.close();
  await browser.close();
  const dir = process.env.CONNECT_REPORT_DIR;
  if (dir) {
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, engine + "-mux.json"), JSON.stringify(results, null, 2));
  }
}
console.log("Browser Connect mux pairs passed", results.filter(r => r.ok).length, "/", results.length);
