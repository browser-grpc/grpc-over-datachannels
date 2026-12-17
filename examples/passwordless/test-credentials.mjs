import { TOTP } from "otpauth";
export const otp = secret => new TOTP({ secret }).generate();
import { generateKeyPair, exportJWK, SignJWT } from "jose";
export async function fixture(issuer) {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const now = Math.floor(Date.now()/1000);
  const sign = (claims = {}, typ = "at+jwt") => new SignJWT({
    iss: issuer, aud: "example.Vault", sub: "test-user", iat: now, exp: now+60, jti: "unit", sid: "sid",
    scope: "vault.read vault.write", roles: ["editor"], ...claims,
  }).setProtectedHeader({ alg: "ES256", typ }).sign(privateKey);
  return { key: await exportJWK(publicKey), sign };
}
