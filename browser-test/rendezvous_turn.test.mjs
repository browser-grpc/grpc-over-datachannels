// The browser uses a relay-only connection to an ordinary JS listener.
import {Server} from "../js/index.js";
import {createEchoService} from "../js/examples/echo_grpc_dc.js";
import {handlers} from "../js/examples/echo_interop.js";
import {serveRendezvous} from "../js/src/rendezvous_server.js";
import {fakeTurnServer} from "../webrtc/js/test/fake_turn.js";
import {runRendezvousRelay} from "./turn-fixture.mjs";

const grpcServer = new Server().addService(createEchoService(handlers));
const listener = await serveRendezvous(grpcServer, {address:"127.0.0.1", port:0});
let turn;
try {
  turn = await fakeTurnServer();
  await runRendezvousRelay([{
    descriptor: listener.descriptor("127.0.0.1"), turn: turn.server, label: "TURN (JS listener)",
  }]);
} finally {
  turn?.close();
  listener.close();
}
console.log("rendezvous-over-TURN browser test passed");
