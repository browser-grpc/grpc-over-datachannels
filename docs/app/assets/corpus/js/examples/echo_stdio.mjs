// Typed reference endpoint for the cross-language transport tests.
import { Duplex } from "node:stream";
import { Server } from "../index.js";
import { StreamDataChannel, stdioChannel } from "../src/stdio.js";
import { createEchoService, EchoClient } from "./echo_grpc_dc.js";
import { handlers, exercise } from "./echo_interop.js";

if (process.argv[2] === "server") {
  const server = new Server();
  server.addService(createEchoService(handlers));
  server.serve(new StreamDataChannel(Duplex.from({ readable: process.stdin, writable: process.stdout })));
} else if (process.argv[2] === "client") {
  try {
    await exercise(new EchoClient(stdioChannel()), line => console.error(line));
  } finally {
    // A standalone IPC proxy keeps its write half open until this child exits.
    // The last completed RPC is the client test's terminal condition.
    process.stdin.unref?.();
  }
} else throw Error("expected client or server");
