import assert from "node:assert/strict";
import { oidcAuth, serviceToken } from "./authorization.mjs";
const issuer = process.env.OIDC_ISSUER;
const url = issuer + "/protocol/openid-connect/";
const config = { issuer, jwksURI: url + "certs", audience: "example.Vault", keycloak: true };
const token = await serviceToken({ tokenURL: url + "token", clientId: "machine", secret: process.env.CLIENT_SECRET });
const call = async (opts, scope) => (await oidcAuth(opts)).guard("oidc", scope, (_, ctx) => ctx.claims.azp)(
  null, { metadata: { authorization: "Bearer " + token } });
assert.equal(await call(config, ""), "machine");
await assert.rejects(call(config, "vault.admin"), { code: 7 });
await assert.rejects(call({ ...config, audience: "wrong" }, ""), { code: 16 });
await assert.rejects(call({ ...config, issuer: issuer + "/wrong" }, ""), { code: 16 });
console.log("Keycloak client credentials, TLS, JWKS, audience, issuer and scope OK");
