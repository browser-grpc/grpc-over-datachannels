// A virtual CTAP2 authenticator exercises the actual browser API and
// DataChannel, including public and protected services sharing one endpoint.
import { chromium, webkit, devices } from "playwright";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { createServer as proxyServer, request } from "node:http";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
const managed = process.env.AUTH_MANAGED === "1";
const adminKey = randomBytes(32).toString("hex");
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith("AUTH_")) delete env[k];
if (managed || process.env.AUTH_EXTENDED) Object.assign(env, {
  AUTH_RECOVERY:"1", AUTH_AUTO_RENEW:"1", AUTH_LIVE_SECONDS:"1",
});
if (process.env.AUTH_MATRIX) Object.assign(env, {
  AUTH_INTROSPECT: "1",
  AUTH_ECHO_COMMAND: JSON.stringify([resolve(process.env.AUTH_MATRIX_ROOT || ".", "go/build/echo_server_stdio")]),
});
if (managed) Object.assign(env, { AUTH_ADMIN_TOKEN: adminKey, AUTH_TOTP: "1",
  ...(process.env.AUTH_TEST_REDIS ? { AUTH_REDIS_URL: process.env.AUTH_TEST_REDIS, AUTH_CLUSTER_KEY: randomBytes(32).toString("hex") } : {}) });
async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  return port;
}
const port = await freePort();
let fixture;
if (process.env.BENCH_AUTH_LOAD === "1") {
  env.AUTH_INTROSPECT="1";
  if (env.AUTH_REDIS_URL) {
    fixture=await (await import("../examples/passwordless/load.mjs")).redisFixture(env.AUTH_REDIS_URL);
    env.AUTH_REDIS_URL=fixture.url;
  }
}
if (process.env.AUTH_NATIVE || process.env.BENCH_REVOKE) env.AUTH_INTROSPECT = "1";
const children = [];
const data = mkdtempSync(resolve(tmpdir(), "vault-"));
let browser, proxy;
async function start(p) {
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: fileURLToPath(new URL("../examples/passwordless/", import.meta.url)),
    env: { ...env, PORT: String(p), AUTH_ORIGIN: "http://localhost:"+port, AUTH_DATABASE: managed ? ":memory:" : resolve(data, "users.sqlite") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(proc);
  await Promise.race([once(proc.stdout, "data"), once(proc, "exit").then(() => { throw Error("Server stopped"); })]);
}
try {
  if (env.AUTH_CLUSTER_KEY) {
    // Force every ceremony to finish on a different replica.
    const targets = [];
    proxy = proxyServer((req, res) => {
      const upstream = request({ hostname: "127.0.0.1", port: targets[Number(req.url.endsWith("/verify") || req.url === "/auth/inspect")],
        path: req.url, method: req.method, headers: req.headers }, reply => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      });
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    });
    proxy.listen(port, "127.0.0.1");
    await once(proxy, "listening");
    for (let i=0; i<2; i++) { targets.push(await freePort()); await start(targets[i]); }
  } else await start(port);
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.on("pageerror", e => console.error(e.message));
  page.on("response", res => { if (res.status() >= 400) console.log(res.status(), res.url()); });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  async function device(transport="usb") {
    return (await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport, hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    } })).authenticatorId;
  }
  const primary = await device("internal");
  const presence = (authenticatorId,enabled)=>cdp.send("WebAuthn.setAutomaticPresenceSimulation",{authenticatorId,enabled});
  if (managed) await page.addInitScript(() => {
    for (const method of ["parseCreationOptionsFromJSON","parseRequestOptionsFromJSON"]) {
      Object.defineProperty(PublicKeyCredential, method, { value: undefined });
    }
    Object.defineProperty(PublicKeyCredential.prototype, "toJSON", { value: undefined });
  });
  if (managed && process.env.AUTH_MOBILE_PROFILES === "1") {
    for (const [engine,profile] of [[chromium,"Pixel 7"],[webkit,"iPhone 13"]]) {
      const mobile=await engine.launch();
      try {
        const tab=await mobile.newPage(devices[profile]);
        const errors=[];
        tab.on("pageerror",error=>errors.push(error.message));
        await tab.goto("http://localhost:"+port);
        await tab.locator("#add").waitFor({state:"visible"});
        assert.equal(await tab.locator("#name,input[type=email]").count(),0);
        for (const id of ["#login","#register","#showKeys","#recover","#logout"]) {
          await tab.locator(id).scrollIntoViewIfNeeded();
          assert.ok(await tab.locator(id).evaluate(el=>{
            const rect=el.getBoundingClientRect();
            return rect.width>=44 && rect.height>=44 && rect.right<=innerWidth &&
              rect.bottom<=document.querySelector("#output").getBoundingClientRect().top;
          }),profile+" "+id);
        }
        assert.deepEqual(errors,[]);
        console.log(profile,"emulated viewport and touch controls OK");
      } finally { await mobile.close(); }
    }
  }
  await page.goto("http://localhost:" + port);
  assert.ok(await page.isHidden("#trust"));
  assert.equal((await page.request.get("http://localhost:"+port+"/trust/trust.mjs")).status(),404);
  if (managed) {
    await page.setViewportSize({ width: 380, height: 804 });
    assert.ok(await page.evaluate(() => document.querySelector("main").getBoundingClientRect().bottom <=
      document.querySelector("#output").getBoundingClientRect().top));
  }
  async function check(selector, expected) {
    await page.locator(selector).first().click();
    await page.waitForFunction(() => !document.querySelector("#login").disabled);
    const text = await page.textContent("#output");
    assert.match(text, expected, selector + " → " + text);
  }
  // Exercise replay checks without ever logging a token.
  async function captured(selector, expected, endpoint) {
    const response = page.waitForResponse(r => r.url().endsWith("/auth/" + endpoint));
    response.catch(()=>{});
    await check(selector, expected);
    return (await response).json();
  }
  const valid = token => page.evaluate(async token => (await fetch("/auth/sessions", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: "{}",
  })).ok, token);
  await check("#health", /healthy/);
  await check("#read", /^16 /);
  if (process.env.AUTH_MATRIX) await check("#echo", /^16 /);
  else assert.equal(await page.isVisible("#echo"), false);
  const admin = await browser.newPage();
  const origin = new URL(page.url()).origin;
  if (managed) {
    await check("#register", /rejected/);
    await admin.goto(origin + "/admin");
    await admin.fill("#token", "0".repeat(64));
    await admin.click("#connect");
    await admin.waitForFunction(() => document.querySelector("#output").textContent.includes("rejected"));
    await admin.fill("#token", adminKey);
    await admin.click("#connect");
    await admin.click("#invite");
    await admin.waitForFunction(() => document.querySelector("#code").textContent.length > 0);
    await page.fill("#invite", await admin.textContent("#code"));
  } else {
    assert.equal((await fetch(origin + "/admin")).status, 404);
    assert.equal(await page.isVisible("#setup"), false);
  }
  assert.equal(await page.locator("#name, input[type=email]").count(), 0);
  const registration = await captured("#register", /Registered/, "register/options");
  assert.equal(registration.publicKey.authenticatorSelection.residentKey, "required");
  assert.ok(registration.publicKey.user.name.startsWith("vault-"));
  if (managed) await check("#register", /rejected/);
  if (!managed) {
    const exited = once(children[0],"exit");
    children[0].kill();
    await exited;
    env.AUTH_LEGACY_LOGIN = "1";
    await start(port);
    const named = await fetch(origin+"/auth/login/options", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: registration.publicKey.user.name }),
    });
    assert.equal(named.status, 400, "new accounts must still require the discoverable flow");
  }
  await page.reload();
  await check("#health", /healthy/);
  await check("#read", /^16 /);
  await page.route("**/auth/login/verify", route => {
    const body = route.request().postDataJSON();
    body.response.response.userHandle = "YXR0YWNrZXI";
    return route.continue({ postData: JSON.stringify(body) });
  }, { times: 1 });
  await check("#login", /rejected/);
  if (managed && process.env.BENCH_REVOKE === "1") {
    // Revoke on the first replica and inspect on the second, without retries.
    async function post(path, token, data, status) {
      const response = await fetch(origin+"/auth/"+path, {
        method: "POST", headers: { origin, authorization: "Bearer "+token, "content-type": "application/json" },
        body: JSON.stringify(data),
      });
      await response.arrayBuffer();
      assert.equal(response.status, status, path);
    }
    const ack = [], denied = [];
    for (let i = -5; i < 100; i++) {
      const { token, sessionId } = await captured("#login", /Signed in/, "login/verify");
      await post("inspect", token, {}, 200);
      const start = performance.now();
      await post("admin/revoke", adminKey, { sid: sessionId }, 200);
      const end = performance.now();
      await post("inspect", token, {}, 400);
      if (i >= 0) {
        denied.push(performance.now() - start);
        ack.push(end - start);
      }
    }
    for (const [event, values] of Object.entries({ ack, denied })) {
      values.sort((a,b) => a-b);
      console.log("Revoke", env.AUTH_CLUSTER_KEY ? "two replicas" : "memory", event,
        "ms, n=100, p50/p95/p99/max", ...[49,94,98,99].map(i => values[i].toFixed(3)));
    }
  }
  const selection = page.waitForResponse(r => r.url().endsWith("/auth/login/options"));
  const first = await captured("#login", /Signed in/, "login/verify");
  assert.equal((await (await selection).json()).publicKey.allowCredentials, undefined);
  assert.equal(first.token.split(".").length, 3);
  assert.ok(await valid(first.token));
  if (process.env.BENCH_AUTH_LOAD === "1") {
    await (await import("../examples/passwordless/load.mjs")).inspectLoad(origin,first.token,fixture);
  }
  if (process.env.AUTH_MATRIX) await check("#echo", /echo: hello/);
  if (process.env.AUTH_NATIVE) await (await import("./auth-matrix.mjs")).testServers(page.url().slice(0,-1), first.token);
  await check("#read", /Authorized/);
  await check("#write", /^7 /);
  const rotated = await captured("#refresh", /refreshed/, "refresh");
  assert.equal(rotated.sessionId, first.sessionId);
  assert.equal(await valid(first.token), false);
  assert.ok(await valid(rotated.token));
  await check("#read", /Authorized/);
  const second = await captured("#login", /Signed in/, "login/verify");
  await check("#list", /sessions: 2/);
  const revoke = () => check("#sessions button", /Session revoked/);
  if (process.env.AUTH_NATIVE) await (await import("./auth-matrix.mjs")).onlineServers(origin, rotated.token, revoke);
  else await revoke();
  assert.equal(await valid(rotated.token), false);
  assert.ok(await valid(second.token));
  await check("#list", /sessions: 1/);
  await check("#refresh", /refreshed/);
  await check("#logout", /Signed out/);
  assert.equal(await valid(second.token), false);
  await check("#read", /^16 /);
  await check("#health", /healthy/);
  assert.equal(await page.locator("#lesson .done").count(), 5);
  if (env.AUTH_RECOVERY) {
    const owner = await captured("#login", /Signed in/, "login/verify");
    const subject = token=>JSON.parse(Buffer.from(token.split(".")[1],"base64url")).sub;
    await check("#showKeys", /Passkeys: 1/);
    assert.equal(await page.locator("#keyList button").count(),1);
    let backup;
    await page.route("**/auth/confirm/verify",async route=>{
      await presence(primary,false);
      backup = await device();
      await route.continue();
    },{times:1});
    await check("#add",/Verified/);
    await check("#saveKey",/Passkey added/);
    const other = await captured("#login", /Signed in/, "login/verify");
    assert.equal(subject(other.token),subject(owner.token));
    await check("#showKeys",/Passkeys: 2/);
    page.once("dialog",d=>d.accept("First device"));
    await check("#keyList button",/Passkeys: 2/);
    assert.match(await page.textContent("#keyList"),/First device/);
    if (managed) {
      await admin.waitForFunction(()=>document.querySelector("#keyRows").textContent.includes("First device"));
      assert.match(await admin.textContent("#sessions"),/session ends/);
    }
    page.once("dialog",d=>d.accept());
    await check("#keyList li:first-child button:last-child",/Passkey revoked/);
    assert.equal(await valid(owner.token),false);
    assert.ok(await valid(other.token));
    await presence(backup,false);
    await presence(primary,true);
    await check("#login",/rejected/);
    await presence(primary,false);
    await presence(backup,true);
    await check("#issueCodes",/Save these account/);
    const [code,stale] = (await page.textContent("#codes")).split("\n");
    await check("#hideCodes",/hidden/);
    await presence(backup,false);
    await device();
    const recover = async (value,expected)=>{
      await page.fill("#recovery",value);
      page.once("dialog",d=>d.accept());
      await check("#recover",expected);
    };
    await recover(code,/Account recovered/);
    assert.equal(await valid(other.token),false);
    await recover(code,/rejected/);
    await recover(stale,/rejected/);
    const replacement = await captured("#login",/Signed in/,"login/verify");
    assert.equal(subject(replacement.token),subject(owner.token));
    await check("#showKeys",/Passkeys: 1/);
    await check("#logout",/Signed out/);
    console.log("Multiple authenticators, labels, revocation, recovery and replay denial OK");
  } else {
    assert.equal(await page.isVisible("#keys"),false);
    assert.equal(await page.isVisible("#renewal"),false);
  }
  if (managed) {
    const third = await captured("#login", /Signed in/, "login/verify");
    await admin.locator("#users button", { hasText: "editor" }).click();
    await admin.waitForFunction(() => document.querySelector("#users").textContent.includes("· editor"));
    assert.equal(await valid(third.token), false);
    await check("#login", /Signed in/);
    await check("#write", /Write authorized/);
    await admin.locator("#sessions button").first().click();
    await admin.waitForFunction(() => document.querySelector("#events").textContent.includes("revoke"));
    await check("#read", /^16 /);
    await check("#login", /Signed in/);
    await check("#begin", /Add the key/);
    const { otp } = await import("../examples/passwordless/test-credentials.mjs");
    const code = otp(await page.textContent("#secret"));
    await page.fill("#code", code);
    await check("#confirm", /Save these/);
    const recovery = (await page.textContent("#secret")).split("\n");
    assert.equal(recovery.length, 8);
    await page.fill("#code", code);
    await check("#login", /rejected/);
    await page.fill("#code", recovery[0]);
    await check("#login", /Signed in/);
    await page.fill("#code", recovery[0]);
    await check("#login", /rejected/);
    await check("#read", /Authorized/);
    const publicKey = async () => (await fetch(origin + "/public-key")).json();
    const previous = await publicKey();
    admin.once("dialog", d => d.accept());
    await admin.click("#rotate");
    await admin.waitForFunction(() => document.querySelector("#events").textContent.includes("key rotation"));
    assert.notDeepEqual(previous, await publicKey());
    await check("#read", /^16 /);
    assert.match(await admin.textContent("#events"), /denied/);
    assert.match(await admin.textContent("#rpc"), /Vault\/Read/);
    assert.match(await admin.textContent("#relay"), /Not connected/);
    const log = await admin.textContent("#events");
    assert.ok(![adminKey, first.token, recovery[0]].some(value => log.includes(value)));
    console.log("Invites, roles, forced logout, TOTP, recovery, rotation and dashboard OK");
  }
  console.log("Passkey, JWT, scopes, refresh, revoke and logout over WebRTC OK");
} finally {
  fixture?.close();
  proxy?.close();
  children.forEach(child => child.kill());
  await browser?.close();
  rmSync(data, {recursive:true, force:true});
}
