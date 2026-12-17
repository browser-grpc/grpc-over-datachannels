import { test } from "node:test";
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Channel, Server, memoryDataChannelPair, StatusCode } from "../../js/index.js";
import { issueRendezvousToken } from "../../js/src/rendezvous.js";
import { authorization, oidcAuth, rendezvousAuth } from "./authorization.mjs";
import { passkeyIssuer } from "./passkeys.mjs";
import { createHealthService, createVaultService, HealthClient, VaultClient } from "./vault_grpc_dc.js";
import { Request, Reply } from "./vault_pb.js";

const unauthenticated = { code: StatusCode.UNAUTHENTICATED };
const denied = { code: StatusCode.PERMISSION_DENIED };
const handlers = {
  read: (_, ctx) => new Reply({ message: ctx.claims.sub }),
  write: () => { throw Error("must not enter handler"); },
  async *watch(_, ctx) { yield new Reply({ message: ctx.claims.sub }); },
  async collect(input, ctx) { for await (const _ of input) {} return new Reply({ message: ctx.claims.sub }); },
  async *chat(input, ctx) { for await (const _ of input) yield new Reply({ message: ctx.claims.sub }); },
};
test("only protected factories require auth, including all stream shapes", async () => {
  const auth = authorization("passkey", async token => {
    if (token !== "valid") throw Error("private verifier error");
    return { sub: "subject", scopes: ["vault.read"] };
  });
  assert.throws(() => createVaultService(handlers));
  assert.throws(() => createVaultService(handlers, authorization("oidc", () => null)), /requires passkey/);
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createHealthService({ check: () => new Reply({ message: "public" }) }));
  server.addService(createVaultService(handlers, auth));
  server.serve(b);
  const channel = new Channel(a);
  const req = new Request();
  assert.equal((await new HealthClient(channel).check(req)).message, "public");
  const vault = new VaultClient(channel);
  await assert.rejects(vault.read(req), unauthenticated);
  const invalid = new VaultClient(channel.withMetadata({ authorization: "Bearer wrong" }));
  await assert.rejects(invalid.read(req), { ...unauthenticated, message: /^UNAUTHENTICATED: Valid bearer token required$/ });
  const ok = new VaultClient(channel.withMetadata({ authorization: "Bearer valid" }));
  assert.equal((await ok.read(req)).message, "subject");
  await assert.rejects(ok.write(req), denied);
  const stream = async promise => {
    const results = [];
    for await (const item of await promise) results.push(item.message);
    return results;
  };
  for (const call of [client => stream(client.watch(req)), client => stream(client.chat([req])),
                      async client => [(await client.collect([req])).message]]) {
    await assert.rejects(call(vault), unauthenticated);
    assert.deepEqual(await call(ok), ["subject"]);
  }
  a.close();
});

test("legacy credentials require matching issuer, audience, expiry and all scopes", async () => {
  const config = { secret: "fixture-only", issuer: "local", audience: "vault" };
  const auth = await rendezvousAuth(config);
  const call = auth.guard("rendezvous", "a b", handlers.read);
  const read = async claims => call(null, { metadata: { authorization: "Bearer " +
    await issueRendezvousToken(config.secret, claims) } });
  const claims = { sub: "user", iss: "local", aud: "vault", exp: Math.floor(Date.now()/1000)+60, scopes: ["b","a"] };
  assert.equal((await read(claims)).message, "user");
  await assert.rejects(read({ ...claims, scopes: ["a"] }), denied);
  for (const change of [{ aud: "wrong" }, { iss: "wrong" }, { exp: 1 }, { exp: 0 }]) {
    await assert.rejects(read({ ...claims, ...change }), unauthenticated);
  }
});

test("external JWT access tokens use the configured JWKS and reject wrong claims", async t => {
  const issuer = "https://id.example";
  const config = { issuer, audience: "vault", jwksURI: issuer + "/keys" };
  await assert.rejects(oidcAuth({ ...config, jwksURI: "http://id.example/keys" }));
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(String(url), config.jwksURI);
    requests++;
    return Response.json({ keys: [{ ...jwk, kid: "demo" }] });
  });
  const auth = await oidcAuth(config);
  const call = auth.guard("oidc", "read", handlers.read);
  const read = async (changes = {}, typ = "at+jwt", key = privateKey) => {
    const token = await new SignJWT({ sub: "a", iss: issuer, aud: "vault", scope: "read",
      exp: Math.floor(Date.now()/1000)+60, ...changes })
      .setProtectedHeader({ alg: "ES256", kid: "demo", typ }).setIssuedAt().sign(key);
    return call(null, { metadata: { authorization: "Bearer " + token } });
  };
  assert.equal((await read()).message, "a");
  await assert.rejects(read({ scope: "another" }), denied);
  for (const change of [{ exp: 1 }, { aud: "wrong" }, { iss: "wrong" }, { sub: "" }]) {
    await assert.rejects(read(change), unauthenticated);
  }
  await assert.rejects(read({}, "JWT"), unauthenticated);
  await assert.rejects(read({}, "at+jwt", (await generateKeyPair("ES256")).privateKey), unauthenticated);
  assert.equal(requests, 1);
});

test("registration is closed by default and challenges are single-use and purpose-bound", async () => {
  const opts = { origin: "http://localhost:8088", audience: "vault" };
  await assert.rejects(passkeyIssuer({ ...opts, origin: "http://example.org" }));
  const closed = await passkeyIssuer(opts);
  await assert.rejects(closed.options("register", "alice"));
  closed.close();
  const app = await passkeyIssuer({ ...opts, allowRegistration: () => true });
  const { ceremony, publicKey } = await app.options("register", "alice");
  assert.equal(publicKey.authenticatorSelection.userVerification, "required");
  await assert.rejects(app.finish("login", ceremony, {}), /Authentication failed/);
  await assert.rejects(app.finish("register", ceremony, {}), /Authentication failed/);
  await assert.rejects(app.verify("invalid"));
  app.close();
});

import { memorySessions, redisSessions } from "./sessions.mjs";
import { gatewayService } from "./gateway.mjs";
import { serviceToken } from "./authorization.mjs";
test("role and scope must both match and stream revocation stops the next message", async () => {
  const events = [];
  let claims = { sub: "account", scopes: ["write"], roles: ["reader"] };
  const adapter = authorization("passkey", async () => claims, e => events.push(e));
  const call = adapter.guard("passkey", "write", async function* (input) {
    for await (const value of input) yield value;
  }, "editor");
  const ctx = { path: "/Test/Chat", metadata: { authorization: "Bearer secret" } };
  await assert.rejects(call([], ctx), denied);
  claims = { ...claims, roles: ["editor"], scopes: [] };
  await assert.rejects(call([], ctx), denied);
  claims.scopes.push("write");
  const stream = await call((async function* () { yield 1; yield 2; })(), ctx);
  assert.equal((await stream.next()).value, 1);
  claims = null;
  await assert.rejects(stream.next(), unauthenticated);
  assert.deepEqual(events.map(e => e.result), ["denied","denied","allowed","unauthenticated"]);
  assert.ok(!JSON.stringify(events).includes("secret"));
});
test("management and factor endpoints are closed by default", async () => {
  const issuer = await passkeyIssuer({ origin: "http://localhost:8088", audience: "example.Vault" });
  try {
    await assert.rejects(issuer.admin("state", {}));
    await assert.rejects(issuer.beginFactor("invalid"));
    await assert.rejects(serviceToken({ tokenURL: "http://localhost/token", clientId: "x", secret: "s" }));
    assert.throws(() => gatewayService({ methods: { Foo: { path: "/Foo", kind: "unary" } } },
      {}, issuer.auth, new Map()), /Missing gateway policy/);
  } finally { issuer.close(); }
});
async function sessionRace(one, two) {
  const row = { sid: "s", jti: "original", exp: Math.floor(Date.now()/1000)+60 };
  try {
    assert.equal(await one.put({ ...row, exp: 1 }), false);
    assert.equal(await one.put(row), true);
    assert.equal((await two.get(row.sid)).jti, row.jti);
    const race = await Promise.all([one.put({ ...row, jti: "a" }, row.jti), two.put({ ...row, jti: "b" }, row.jti)]);
    assert.equal(race.filter(Boolean).length, 1);
    const winning = (await one.list())[0];
    await two.delete(row.sid);
    assert.equal(await one.put(row, winning.jti), false);
    assert.equal((await two.list()).length, 0);
  } finally { one.close(); if (two !== one) two.close(); }
}
test("refresh CAS and revocation", async () => {
  const store = memorySessions();
  await sessionRace(store, store);
});
if (process.env.AUTH_TEST_REDIS) test("two Redis connections share atomic refresh and revocation", async () => {
  const ns = crypto.randomUUID();
  const open = () => redisSessions(process.env.AUTH_TEST_REDIS, ns);
  await sessionRace(await open(), await open());
});

import { localState, sharedState, signingKeys } from "./state.mjs";
import { jwtVerify } from "jose";

test("discoverable login requires no identifier and management requires an invitation", async () => {
  const issuer = await passkeyIssuer({ origin: "http://localhost:8088", audience: "vault", management: true });
  try {
    await assert.rejects(issuer.options("register"));
    const { code } = await issuer.admin("invite", {});
    const reg = await issuer.options("register", undefined, code);
    assert.equal(reg.publicKey.authenticatorSelection.residentKey, "required");
    assert.equal(reg.publicKey.authenticatorSelection.userVerification, "required");
    assert.match(reg.publicKey.user.name, /^vault-[a-f0-9]{16}$/);
    const get = await issuer.options("login");
    assert.ok(!Object.hasOwn(get.publicKey, "allowCredentials"));
    await assert.rejects(issuer.finish("login", get.ceremony, {}));
    await assert.rejects(issuer.finish("login", get.ceremony, {}), /Authentication failed/);
    for (const raw of ["", "a.b.c", "x".repeat(8200), null, "e30.e30."]) await assert.rejects(issuer.verify(raw));
  } finally { issuer.close(); }
});

async function keyLifecycle(a,b) {
  let clock = 100;
  const rings = await Promise.all([a,b].map(store => signingKeys(store,60,90,() => clock)));
  try {
    const [old, peer] = rings;
    const signer = await old.signer();
    const token = await new SignJWT({sub:"demo"}).setProtectedHeader({kid:signer.kid,alg:"ES256"}).sign(signer.privateKey);
    const verify = () => jwtVerify(token, ({kid}) => peer.lookup(kid), {algorithms:["ES256"]});
    await verify();
    clock += 61;
    const current = await Promise.all(rings.map(r => r.jwks()));
    assert.deepEqual(current[0],current[1]);
    assert.equal(current[0].keys.length,2);
    assert.ok(current[0].keys.every(k => !k.d && k.use === "sig"));
    await verify();
    clock += 91;
    await assert.rejects(verify());
    await old.rotate();
    assert.equal((await peer.jwks()).keys.length,1);
    await a.put("challenge",{value:"one"},120);
    const claims = await Promise.all([a.take("challenge"), b.take("challenge")]);
    assert.equal(claims.filter(Boolean).length,1);
    for (let i=0;i<5;i++) await a.limit("limit",5,60);
    await assert.rejects(async () => b.limit("limit",5,60), /Too many/);
  } finally {
    rings.forEach(r => r.close());
    a.close();
    if (a!==b) b.close();
  }
}
test("automatic rollover, overlap, retirement, emergency rotation and replay controls", async () => {
  const store = localState();
  await keyLifecycle(store,store);
});
if (process.env.AUTH_TEST_REDIS) test("replicas agree on active key, rate limit and one-use challenges", async () => {
  const ns = crypto.randomUUID();
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const open = () => sharedState(process.env.AUTH_TEST_REDIS,ns,secret);
  await keyLifecycle(await open(),await open());
  const untrusted = await sharedState(process.env.AUTH_TEST_REDIS,ns,"0".repeat(64));
  try { await assert.rejects(untrusted.get("keys")); } finally { untrusted.close(); }
});

import { telemetry } from "./telemetry.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
test("dashboard collects RPC outcomes and allowlisted TURN fields from a loopback monitor", async () => {
  const server = {};
  assert.throws(() => telemetry(server, "https://example.com"));
  const http = createServer((req,res) => {
    assert.equal(req.url, "/api/stats");
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify({ Relay:{State:"serving",Allocations:3,Limit:10,Denied:2,private:"secret"} }));
  });
  http.listen(0,"127.0.0.1");
  await once(http,"listening");
  try {
    const read = telemetry(server, "http://127.0.0.1:"+http.address().port);
    server.monitor("/example.Vault/Read")("UNAUTHENTICATED");
    const stats = await read();
    assert.equal(stats.rpc[0].errors,1);
    assert.equal(stats.relay.allocations,3);
    assert.ok(!JSON.stringify(stats).includes("secret"));
  } finally { http.close(); }
});

test("old SQLite credentials retain their opt-in named lookup after migration", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const database = join(dir, "accounts.sqlite");
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE users (name TEXT PRIMARY KEY, sub TEXT UNIQUE, id TEXT UNIQUE, key BLOB, counter INTEGER)");
  db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, ?)").run("old", "subject", "Y3JlZA", Buffer.from("key"), 0);
  db.close();
  const issuer = await passkeyIssuer({ database, origin: "http://localhost:8088", audience: "vault" });
  try {
    const legacy = await issuer.options("login", "old");
    assert.equal(legacy.publicKey.allowCredentials[0].id, "Y3JlZA");
    assert.equal((await issuer.options("login")).publicKey.allowCredentials, undefined);
  } finally { issuer.close(); }
});

import { renewal } from "./renewal.mjs";
test("foreground renewal uses jitter, waits for activity, coalesces requests and honors the session ceiling", async () => {
  let clock=0, callback, delay, requests=0, expired=0;
  let session={expiresAt:300,sessionExpiresAt:480};
  const timer=renewal({current:()=>session,replace:s=>session=s,expired:()=>expired++,visible:()=>true,
    refresh:async()=>{requests++;return {expiresAt:480,sessionExpiresAt:480};},
    now:()=>clock,random:()=>0.75,schedule:(fn,d)=>{callback=fn;delay=d;},cancel:()=>{}});
  timer.reset();
  assert.equal(delay,242500);
  clock=delay;
  callback();
  assert.equal(requests,0);
  timer.activity();
  await timer.renew();
  assert.equal(requests,1);
  assert.equal(delay,480000-clock);
  clock=480000;
  callback();
  assert.equal(expired,1);
  assert.equal(session,null);
});
test("a late refresh cannot restore a signed-out session",async()=>{
  let session={expiresAt:300,sessionExpiresAt:800};
  const next=Promise.withResolvers();
  const timer=renewal({current:()=>session,replace:s=>session=s,refresh:()=>next.promise,now:()=>0});
  const pending=timer.renew();
  session=null;
  next.resolve({expiresAt:400});
  await pending;
  assert.equal(session,null);
});
test("an idle authenticated stream is terminated before another message arrives",{timeout:4000},async()=>{
  let active=true;
  const auth=authorization("passkey",async()=>active?{sub:"ok",scopes:[]}:null,undefined,1);
  const ctx={metadata:{authorization:"Bearer token"}};
  const idle=auth.guard("passkey","",async function*(){
    yield "open";
    await new Promise(resolve=>ctx.signal.addEventListener("abort",resolve,{once:true}));
  });
  const stream=await idle({},ctx);
  assert.equal((await stream.next()).value,"open");
  active=false;
  await assert.rejects(stream.next(),unauthenticated);
  assert.ok(ctx.signal.aborted);
});

import { credentialStore } from "./credentials.mjs";
import { DatabaseSync } from "node:sqlite";

async function credentialRace(cluster) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(name TEXT PRIMARY KEY,sub TEXT UNIQUE,id TEXT UNIQUE,key BLOB,counter INTEGER,discoverable INTEGER)");
  try {
    const store=credentialStore(db,cluster);
    const row={name:"vault-test",sub:"subject",id:"primary",key:"YQ==",counter:0};
    await store.register(row);
    const current=await store.read(row.sub);
    current.keys.push({...current.keys[0],id:"second"});
    await store.write(current,"second");
    const first=await store.read(row.sub);
    const second=await store.read(row.sub);
    first.keys.splice(0,1);
    second.keys.splice(1,1);
    const race=await Promise.allSettled([store.write(first),store.write(second)]);
    assert.equal(race.filter(v=>v.status==="fulfilled").length,1);
    const remaining=await store.read(row.sub);
    assert.equal(remaining.keys.length,1);
    const id=remaining.keys[0].id;
    await assert.rejects(store.find(id==="primary"?"second":"primary"));
    await assert.rejects(store.register({...row,name:"other",sub:"other",id}));
    remaining.keys=[];
    await assert.rejects(store.write(remaining));
    assert.equal((await store.find(id)).account.sub,row.sub);
  } finally { db.close(); cluster?.close(); }
}
test("SQLite concurrent removal preserves one credential and cannot resurrect the other",()=>credentialRace());
if (process.env.AUTH_TEST_REDIS) test("Redis concurrent removal preserves one credential and cannot resurrect the other",
  async()=>credentialRace(await sharedState(process.env.AUTH_TEST_REDIS,crypto.randomUUID(),"1".repeat(64))));
