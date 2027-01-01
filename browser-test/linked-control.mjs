// Run only in linked matrix fixtures. The default and differential clients
// keep their local control codecs, including the independent relay observer.
import init, * as wasm from "./dc_connect_gen/dc_connect_wasm.js";
import { observeControl } from "../js/test/control-usage.mjs";
import { bindRustControl, createRustHost, installGoStructCodec } from "../js/src/rust_backend.js";

async function linkedHost(seen) {
  await init();
  await installGoStructCodec(new URL("./dc_bridge_gen/", import.meta.url));
  const core = observeControl(wasm, seen);
  return {core, host:createRustHost(core, globalThis.grpcDcStructTranscode)};
}

export async function installLinkedControl() {
  const {core, host} = await linkedHost(bits => { window.__sdkTraffic = bits; });
  globalThis.grpcDcRust = host;
  return bindRustControl(core);
}

export async function linkedWorkerHost() {
  const {host} = await linkedHost(controls => postMessage({type:"controls", controls}));
  return host;
}
