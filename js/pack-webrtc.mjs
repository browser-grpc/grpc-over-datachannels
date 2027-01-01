// The source adapters share the monorepo's WebRTC stack. Stage its Node
// entry points and wasm-bindgen assets inside the npm package for consumers.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const out = "node-dist";
rmSync(out, { recursive: true, force: true });
mkdirSync(out + "/webrtc", { recursive: true });
for (const name of ["webrtc_direct", "signaling_server", "rendezvous_server"]) {
  const source = readFileSync("src/" + name + ".js", "utf8");
  writeFileSync(out + "/" + name + ".js", source
    .replaceAll('from "./', 'from "../src/')
    .replaceAll("../../webrtc/js/", "./webrtc/"));
}
for (const file of readdirSync("../webrtc/js").filter(name => name.endsWith(".js"))) {
  const source = readFileSync("../webrtc/js/" + file, "utf8");
  writeFileSync(out + "/webrtc/" + file, source
    .replaceAll("../../js/src/", "../../src/")
    .replaceAll("../../browser-test/", "../cores/"));
}
for (const core of ["sctp", "dtls", "ice"]) {
  const dir = "dc_" + core + "_gen";
  mkdirSync(out + "/cores/" + dir, { recursive: true });
  for (const suffix of [".js", "_bg.wasm"]) {
    const path = dir + "/dc_" + core + "_wasm" + suffix;
    copyFileSync("../browser-test/" + path, out + "/cores/" + path);
  }
}
