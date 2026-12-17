// Run from the repository root. Public exports use Node plugins in bin/.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { LANGS } from "../../js/test/interop-languages.mjs";

const base = "examples/passwordless";
const plugins = ["bin/protoc-gen-grpc-dc-"];
if (existsSync("webapp/protoc-gen-grpc-dc.mjs")) plugins.push("webapp/protoc-gen-grpc-dc.mjs");
const languages = ["js", ...Object.keys(LANGS)];
for (const lang of languages) {
  let native;
  for (const plugin of plugins) {
    const dir = mkdtempSync(join(tmpdir(), "policy-"));
    try {
      const run = (proto, ...flags) => execFileSync("protoc", [
        "-I", "proto", "-I", base, "--plugin=protoc-gen-grpc-dc-" + lang + "=" + (plugin.endsWith("-") ? plugin + lang : plugin),
        "--grpc-dc-" + lang + "_out=" + dir, ...flags, base + "/" + proto + ".proto",
      ], { env: { ...process.env, GRPC_DC_LANG: lang }, stdio: "pipe" });
      run("echo_auth", "--grpc-dc-" + lang + "_opt=auth_gateway=policy");
      assert.deepEqual(readdirSync(dir), ["echo_auth_policy.mjs"]);
      const same = (name, folder = "") => assert.equal(readFileSync(join(dir, name),"utf8"),
        readFileSync(join(base, folder, name),"utf8"), lang + " " + plugin + " " + name);
      same("echo_auth_policy.mjs");
      const opt = "--grpc-dc-" + lang + "_opt=";
      run("vault", opt+"auth_config=json");
      same("vault_auth.json");
      const {methods} = JSON.parse(readFileSync(join(dir,"vault_auth.json")));
      assert.equal(methods.length,5);
      assert.deepEqual(methods[1],{path:"/example.Vault/Write",provider:"passkey",scope:"vault.write",role:"editor"});
      assert.throws(() => run("vault", opt+"auth_config=bad"));
      assert.throws(() => run("vault", opt+"auth_config=json,auth_gateway=policy"));
      if (["js","go","rust"].includes(lang)) {
        run("vault");
        const [ext, path] = { js: ["js",""], go: ["go","native/go/pb"], rust: ["rs","native/rust/src"] }[lang];
        same("vault_grpc_dc." + ext, path);
      } else {
        run("vault");
        const guards = readdirSync(dir).filter(name=>!name.endsWith(".json")).map(name => readFileSync(join(dir,name),"utf8"))
          .filter(text => text.includes("vault.write"));
        assert.equal(guards.length,1,lang);
        assert.ok(guards[0].includes('"editor"') && guards[0].includes("authorize"),lang);
        if (native) assert.ok(native === guards[0], lang + " server plugin parity");
        native = guards[0];
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(lang + " policy OK");
}
