// Only the test invitation embeds the Wasm codec. Install it before
// the first dial, without introducing an extra server or fetch.
import {muxOptions} from "./safari-connect.mjs";
import {initSync,Dcs1Schema} from "./dc_bridge_gen/dc_bridge_wasm.js";
import module from "./dc_bridge_gen/dc_bridge_wasm_bg.wasm";
import descriptor from "../fixtures/echo_descriptor_set.bin";

initSync({module});
const schema=new Dcs1Schema(descriptor);
muxOptions.dcs1=schema;
addEventListener("pagehide",()=>schema.free(),{once:true});
