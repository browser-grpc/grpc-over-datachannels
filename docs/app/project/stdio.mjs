import {Duplex} from "node:stream";
import {StreamDataChannel} from "../runtime/js/stdio.js";

// The transport owns readyState and emits close on EOF or stream failure.
export function pipeChannel(readable,writable) {
  return new StreamDataChannel(Duplex.from({readable,writable}));
}
