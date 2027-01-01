// Node --import preloader for the actual SDK in the Echo subprocess.
// Record the first completed call in each family before a peer can be killed.
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { observeControl } from "./control-usage.mjs";
import { bindRustControl, createRustHost, installGoStructCodec } from "../src/rust_backend.js";
import init, * as wasm from "../../browser-test/dc_connect_gen/dc_connect_wasm.js";

const url = new URL("../../browser-test/dc_connect_gen/dc_connect_wasm_bg.wasm", import.meta.url);
await init({module_or_path: await readFile(url)});
const log = process.env.GRPC_DC_JS_PROFILE;
const core = log ? observeControl(wasm, (_, name) => appendFileSync(log, name + "\n")) : wasm;
bindRustControl(core);
if (process.env.GRPC_DC_STRUCT_WASM === "1") {
  await installGoStructCodec(new URL("../../browser-test/dc_bridge_gen/", import.meta.url));
  const convert = globalThis.grpcDcStructTranscode;
  const seen = new Set();
  globalThis.grpcDcStructTranscode = (descriptor, type, data, encode) => {
    const out = convert(descriptor, type, data, encode);
    if (log && typeof out !== "string" && !seen.has(encode)) {
      seen.add(encode);
      appendFileSync(log, encode ? "structEncode\n" : "structDecode\n");
    }
    return out;
  };
  globalThis.grpcDcRust = createRustHost(core, globalThis.grpcDcStructTranscode);
}
