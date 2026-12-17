import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Channel, Server, memoryDataChannelPair } from "../js/index.js";
import { fixture } from "../examples/passwordless/test-credentials.mjs";
import { policy } from "../examples/passwordless/echo_auth_policy.mjs";
import { LANGS } from "../js/test/interop-languages.mjs";
import { EchoClient, createEchoService } from "../js/examples/echo_grpc_dc.js";
import { EchoRequest } from "../js/examples/echo_pb.js";
import { VaultClient } from "../examples/passwordless/vault_grpc_dc.js";
import { Request } from "../examples/passwordless/vault_pb.js";
import { gatewayService, privateBackend } from "../examples/passwordless/gateway.mjs";
import { authorization } from "../examples/passwordless/authorization.mjs";

const native = fileURLToPath(new URL("../examples/passwordless/native/", import.meta.url));
const messages = async stream => {
  const out = [];
  for await (const item of await stream) out.push(item.message);
  return out;
};
const bearer = token => ({ authorization: "Bearer " + token });
export async function testServers(issuer, token) {
  const jwk = await (await fetch(issuer + "/public-key")).json();
  for (const binary of ["vault-go", "rust/target/debug/vault-auth"]) {
    const start = key => privateBackend([native + binary], { env: { VAULT_ISSUER: issuer, VAULT_JWK: JSON.stringify(key) } });
    const { key, sign } = await fixture(issuer);
    const test = start(key);
    try {
      const write = raw => new VaultClient(test.channel.withMetadata(bearer(raw))).write(new Request());
      assert.equal((await write(await sign())).message, "write");
      for (const claims of [{ roles: ["reader"] }, { scope: "vault.read" }]) {
        await assert.rejects(write(await sign(claims)), { code: 7 });
      }
      for (const claims of [
        { iss: "untrusted" }, { aud: "another" }, { exp: 1 }, { exp: undefined },
        { nbf: "invalid" }, { nbf: Math.floor(Date.now() / 1000) + 3600 }, { sub: "" },
      ]) {
        await assert.rejects(write(await sign(claims)), { code: 16 });
      }
      await assert.rejects(write(await sign({}, "JWT")), { code: 16 });
      await assert.rejects(write(token), { code: 16 });
    } finally { test.close(); }
    const backend = start(jwk);
    try {
      const req = new Request({ message: "hello" });
      const call = value => new VaultClient(value ? backend.channel.withMetadata(bearer(value)) : backend.channel);
      const ok = call(token);
      const bad = call(token.slice(0, -8) + "AAAAAAAA");
      await assert.rejects(bad.read(req), { code: 16 });
      await assert.rejects(ok.write(req), { code: 7 });
      for (const [run, expected] of [
        [async c => (await c.read(req)).message, "read"],
        [c => messages(c.watch(req)), ["hello"]],
        [async c => (await c.collect([req])).message, "collected"],
        [c => messages(c.chat([req])), ["hello"]],
      ]) {
        await assert.rejects(run(call()), { code: 16 });
        assert.deepEqual(await run(ok), expected);
      }
      console.log(binary + " native JWT and all four RPC shapes OK");
    } finally { backend.close(); }
  }
  if (!process.env.AUTH_MATRIX) return;
  const auth = authorization("passkey", async raw => {
    const response = await fetch(issuer + "/auth/inspect", { method: "POST", body: "{}",
      headers: { origin: issuer, "content-type": "application/json", ...bearer(raw) } });
    if (!response.ok) throw Error();
    return response.json();
  });
  for (const [lang, { server: command }] of Object.entries(LANGS)) {
    const backend = privateBackend(command, { cwd: process.env.AUTH_MATRIX_ROOT, env: process.env });
    const [a,b] = memoryDataChannelPair();
    try {
      const server = new Server();
      server.addService(gatewayService(createEchoService({}), backend.channel, auth, policy));
      server.serve(b);
      const ch = new Channel(a);
      const client = new EchoClient(ch.withMetadata(bearer(token)));
      const req = new EchoRequest({ message: "hello", count: 3 });
      await assert.rejects(new EchoClient(ch).unary(req), { code: 16 });
      assert.equal((await client.unary(req)).message, "echo: hello");
      assert.deepEqual(await messages(client.serverStream(req)), ["hello","hello","hello"]);
      assert.equal((await client.clientStream([req,req])).message, "hello+hello");
      assert.deepEqual(await messages(client.bidi([req])), ["hello"]);
      console.log(lang + " gateway OK");
    } finally { a.close(); backend.close(); }
  }
}

// Exercise both checks on the same connections before and after revocation.
export async function onlineServers(issuer, token, revoke) {
  const backends = ["vault-go", "rust/target/debug/vault-auth"].map(binary =>
    privateBackend([native+binary], { env: { VAULT_ISSUER: issuer, VAULT_ONLINE: "1" } }));
  try {
    const clients = backends.map(b => new VaultClient(b.channel.withMetadata(bearer(token))));
    const req = new Request();
    for (const c of clients) {
      assert.equal((await c.read(req)).message, "read");
      await assert.rejects(c.write(req), { code: 7 });
    }
    const idle = await Promise.all(clients.map(async c=>{
      const hold = Promise.withResolvers();
      const stream = await c.chat((async function*(){ yield new Request({message:"live"}); await hold.promise; })(),{timeout:6000});
      assert.equal((await stream.next()).value.message,"live");
      return {hold,stream};
    }));
    try {
      await revoke();
      await Promise.all(idle.map(({stream})=>assert.rejects(stream.next(),{code:16})));
    } finally { for (const {hold} of idle) hold.resolve(); }
    console.log("Go and Rust terminated idle bidirectional calls on revocation");
    for (const c of clients) await assert.rejects(c.read(req), { code: 16 });
    console.log("Go and Rust rejected revoked sessions on open connections");
  } finally { backends.forEach(b => b.close()); }
}
