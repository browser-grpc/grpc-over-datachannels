import { Duplex } from "node:stream";
import { StreamDataChannel } from "../src/stdio.js";

// Exercise the same bounded framing, backpressure and EOF handling as the SDK.
export function childChannel(child) {
  return new StreamDataChannel(Duplex.from({ readable: child.stdout, writable: child.stdin }));
}
