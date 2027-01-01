// Each page loads a real generated endpoint. Node relays complete mux frames
// over two SCTP connections, without decoding application payloads.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, startStaticServer } from "./harness.mjs";
import { matrixPairs, nativePeer, endpoints, buildNative } from "../js/test/connect-native.mjs";
import { Peer } from "../webrtc/js/peer.js";
import { connectFrameChannel, MuxFlag } from "../js/src/connectmux.js";

import { bootstrapRetry, finishTrial, pages, runBrowserWorkers, trialFixtures, trialPage, verify, withFrameRelay } from "./connect-pages.mjs";

const engine = process.env.CONNECT_BROWSER || "chromium";
const codec = process.env.MATRIX_CODEC;
const linked = process.env.MATRIX_LINKED_WASM === "1";
const {allControls} = linked ? await import("../js/test/control-usage.mjs") : {};
const session = process.env.MATRIX_SESSION === "1";
if (session && !codec) throw Error("use the codec matrix for shared session checks");
const tools = codec && await import("../js/test/codec-wire.mjs");
const binding = readFileSync(process.env.CONNECT_BINDING);
// Serve the generated binding with the page. Playwright routing would
// intercept every worker fetch and disable the HTTP cache for the page.
const fixtures = trialFixtures(engine, [["browser-test/echo.connect.json",binding]]);
if (codec === "dcs1") fixtures.set("browser-test/echo.dcs1.json",readFileSync(process.env.DCS1_BINDING));
const {server, pageUrl} = await startStaticServer("browser-test", {isolated: true, fixtures});

async function endpoint(lang, role, cleanup, attempt) {
  if (attempt.closed) throw Error("trial closed");
  if (lang.startsWith("native/")) return nativePeer(lang.slice(7), role, cleanup, codec, tools);
  const stage = step => { attempt[role] = step; };
  stage("page");
  const page = await trialPage(attempt, role, cleanup, pageUrl, {
    pageerror: onError, requestfailed: onFailure,
  });
  if (attempt.closed) throw Error("trial closed");
  stage("navigation");
  function onError(e) {
    if (attempt.closed) return;
    if (["navigation","offer"].includes(attempt[role])) attempt.offerError = e;
    const failure = new Error([lang,role,attempt[role],e.message].join(" "));
    if (process.env.CONNECT_DEBUG) console.error(failure.message,e.stack);
    attempt.fail(failure);
  }
  function onFailure(request) {
    const url = new URL(request.url());
    const error = request.failure()?.errorText;
    console.error(lang, role, url.pathname, error);
    if (!attempt.sent && error === "net::ERR_NETWORK_CHANGED" &&
        request.method() === "GET" && url.origin === new URL(pageUrl).origin) {
      attempt.networkChanged = true;
    }
  }
  const path = pages[lang][role === "client" ? 0 : 1];
  const target = codec ? "grpc&codec=" + codec : "connect";
  await page.goto(pageUrl + "/" + path + "?transport=" + target + "&lang=" + lang + "&role=" + role + (session ? "&session=rust" : "") +
    (linked ? "&sdk=rust" : ""));
  stage("offer");
  await page.waitForFunction(() => window.__offer || window.__wasmError);
  const offer = await page.evaluate(() => window.__offer);
  if (!offer) throw Error(await page.evaluate(() => String(window.__wasmError)));
  stage("peer");
  if (attempt.closed) throw Error("trial closed");
  const creating = Peer.create();
  cleanup.push(async () => (await creating).close());
  const peer = await creating;
  const answer = peer.handleOffer(offer);
  stage("answer");
  await page.evaluate(sdp => window.__acceptAnswer(sdp), answer);
  stage("ICE");
  const connected = await peer.connect();
  stage("channel");
  const dc = await new Promise(resolve => connected.onchannel = resolve);
  if (dc.readyState !== "open") await new Promise(resolve => dc.addEventListener("open", resolve, {once: true}));
  stage("ready");
  return { frames: connectFrameChannel(dc),
    sessionStats: () => page.evaluate(() => window.__sessionTraffic),
    sdkStats: () => page.evaluate(() => window.__sdkTraffic),
    run: () => page.evaluate(async role => {
    try {
      return role === "server" ? await window.__runServer() : await (window.__runWasm ?? window.__runDart)();
    } catch (err) {
      throw Error(err?.message ?? String(err));
    }
  }, role) };
}

async function check(client, server, cleanup, attempt, forward) {
  // Two fresh WebKit pages can stall on simultaneous local navigation.
  // Serialize only their setup. Both endpoints remain live for each RPC.
  const first = endpoint(client, "client", cleanup, attempt);
  if (engine === "webkit" && !client.startsWith("native/") && !server.startsWith("native/")) await first;
  const [a, b] = await Promise.all([first, endpoint(server, "server", cleanup, attempt)]);
  const monitor = tools && tools.codecObserver(codec);
  const paths = new Set();
  forward(a.frames, b.frames, data => {
    attempt.sent = true;
    if (monitor) return monitor.observe(true,data);
    if (data[4] === MuxFlag.Headers) {
      paths.add(JSON.parse(new TextDecoder().decode(data.subarray(9)))[":path"]);
    }
  });
  forward(b.frames, a.frames, data => monitor?.observe(false,data));
  attempt.server = "start";
  await b.run();
  attempt.server = "running";
  attempt.client = "running";
  const out = await a.run();
  verify(out, client);
  if (linked) {
    out.sdk = {};
    for (const [role, lang, peer] of [["client",client,a], ["server",server,b]]) {
      if (lang.startsWith("native/")) continue;
      const controls = await peer.sdkStats();
      assert.equal(controls, allControls, "missing Rust SDK execution in " + lang + " " + role + ": " + controls);
      out.sdk[role] = controls;
    }
  }
  if (session) {
    out.session = {};
    for (const [role,lang,peer] of [["client",client,a], ["server",server,b]]) {
      if (lang.startsWith("native/")) { out.session[role] = "native"; continue; }
      const stats = await peer.sessionStats();
      assert.ok(stats?.sent > 0 && stats?.received > 0, "missing Rust session traffic for " + lang);
      out.session[role] = stats;
    }
  }
  if (monitor) return {...out, wire:monitor.finish()};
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
const servers = select(process.env.MATRIX_SERVERS);
const workers = Number(process.env.MATRIX_JOBS || 3);
if (!Number.isSafeInteger(workers) || workers < 1) throw Error("invalid matrix worker count");
const pairs = matrixPairs(select(process.env.MATRIX_CLIENTS), servers);
if (!pairs.length) throw Error("select at least one browser endpoint");
buildNative(pairs.flat().filter(name => name.startsWith("native/")).map(name => name.slice(7)));
// WebKit can stall before local navigation when creating hundreds of
// fresh contexts. Give each worker isolated client/server tabs. Navigate
// each one to a new document for every trial and discard it on failure.
async function worker(browser, batch) {
  const tabs = engine === "webkit" ? {} : null;
  try {
    await runPairs(browser, tabs, batch);
  } finally {
    if (tabs) await Promise.all(Object.values(tabs).map(page => page.close()));
  }
}
async function runPairs(browser, tabs, batch) {
  while (batch.length) {
    if (!browser.isConnected()) throw Error(engine + " disconnected during browser matrix");
    const [client, server, retry] = batch.shift();
    const attempt = {browser, tabs};
    const failure = new Promise((_,reject) => { attempt.fail = reject; });
    const cleanup = [];
    const row = {client, server, engine, ok: false};
    if (process.env.MATRIX_CORE_DIR && [client, server].some(lang => lang.startsWith("native/"))) {
      row.nativeCore = "linked";
    }
    if (retry === "ERR_NETWORK_CHANGED") row.assetReload = retry;
    else if (retry) row.offerRetry = retry;
    try {
      row.output = await withFrameRelay(forward =>
        Promise.race([check(client,server,cleanup,attempt,forward),failure]));
      row.ok = true;
    } catch (err) {
      row.error = String(err);
      row.phase = {client:attempt.client,server:attempt.server,sent:!!attempt.sent};
    } finally {
      await finishTrial(attempt,row,cleanup);
    }
    const reason = !row.ok && bootstrapRetry(engine,attempt,retry);
    if (reason) {
      console.warn(engine,client,"->",server,"retrying setup before first frame",reason,row.error);
      batch.push([client,server,reason]);
      continue;
    }
    if (!row.ok) process.exitCode = 1;
    results.push(row);
    console.log(engine, client, "->", server, row.ok ? "OK" : row.error+" "+JSON.stringify(row.phase));
  }
}
// Keep WebKit's shared network process for at most one full client row.
// Long runs can otherwise lose an offer page after hundreds of negotiations.
// Bound the lifetime before setup. A closed page or a failed RPC stays red.
const batchSize = engine === "webkit" ? servers.length : pairs.length;
try {
  while (pairs.length) {
    const batch = pairs.splice(0,batchSize);
    await runBrowserWorkers(engine, Math.min(batch.length, workers),
      () => launchBrowser(engine, {extraArgs: ["--enable-features=SharedArrayBuffer"]}),
      browser => worker(browser, batch));
  }
} finally {
  server.close();
  const dir = process.env.CONNECT_REPORT_DIR;
  if (dir) {
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, engine + "-" + (codec || "mux") + ".json"), JSON.stringify(results, null, 2));
  }
}
console.log("Browser", codec || "Connect mux", "pairs passed", results.filter(r => r.ok).length, "/", results.length);
