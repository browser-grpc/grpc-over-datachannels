import dgram from "node:dgram";
import { StunMessage, xorMappedAddress } from "../webrtc/js/stun.js";
import { StunAttribute, StunMessageType } from "../webrtc/js/proto_gen.js";

// STUN Binding responder: reports every requester as mapped
// to 127.0.0.2 (its own source port), so the browser's srflx
// candidate names the loopback alias the listener publishes.
export async function fakeStunServer(address = "127.0.0.2") {
  const socket = dgram.createSocket("udp4");
  let requests = 0;
  socket.on("message", (msg, rinfo) => {
    const request = StunMessage.decode(msg);
    if (!request || request.type !== StunMessageType.BINDING_REQUEST) return;
    requests++;
    const resp = new StunMessage(StunMessageType.BINDING_SUCCESS);
    resp.transactionId = Buffer.from(request.transactionId);
    resp.attrs.push([
      StunAttribute.XOR_MAPPED_ADDRESS,
      xorMappedAddress({ address, port: rinfo.port }, request.transactionId),
    ]);
    socket.send(resp.encode(null), rinfo.port, rinfo.address);
  });
  await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
  return { get requests() { return requests; }, server: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}
