// The same generated Echo stubs and runtime used by the project builder.
import { Channel } from "./app/assets/runtime/js/channel.js";
import { Server } from "./app/assets/runtime/js/server.js";
import { connectDuplexChannel } from "./app/assets/runtime/js/connectmux.js";
import { EchoClient, createEchoService } from "./app/gen/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "./app/gen/echo_pb.js";

const form = document.querySelector("#try");
const button = form.querySelector("button");
const output = form.querySelector("output");
const status = form.querySelector(".state");

const service = createEchoService({
  unary: req => new EchoResponse({message: "echo: " + req.message}),
  async *serverStream(req) {
    for (let i = 0; i < req.count; i++) yield new EchoResponse({message: req.message, index: i});
  },
  async clientStream(stream) {
    const parts = [];
    for await (const req of stream) parts.push(req.message);
    return new EchoResponse({message: parts.join(" + ")});
  },
  async *bidi(stream) {
    for await (const req of stream) yield new EchoResponse({message: "echo: " + req.message});
  },
});

// Exchange candidates in this tab, buffering until the remote SDP is set.
async function link(left, right) {
  const incoming = new Promise(resolve => right.ondatachannel = e => resolve(e.channel));
  const outgoing = left.createDataChannel("echo");
  const opened = new Promise(resolve => outgoing.onopen = resolve);
  function forward(src, dst) {
    const waiting = [];
    src.onicecandidate = e => {
      if (!e.candidate) return;
      if (dst.remoteDescription) dst.addIceCandidate(e.candidate).catch(() => {});
      else waiting.push(e.candidate);
    };
    return async () => {
      await dst.setRemoteDescription(src.localDescription);
      for (const candidate of waiting) await dst.addIceCandidate(candidate);
    };
  }
  const offer = forward(left, right), answer = forward(right, left);
  await left.setLocalDescription(await left.createOffer());
  await offer();
  await right.setLocalDescription(await right.createAnswer());
  await answer();
  await opened;
  return [outgoing, await incoming];
}

async function run(a, b) {
  const [left, right] = await link(a, b);
  left.binaryType = right.binaryType = "arraybuffer";
  let channel;
  if (form.protocol.value === "connect") {
    connectDuplexChannel(right, service, {creator: false});
    channel = connectDuplexChannel(left, service, {creator: true});
  } else {
    const server = new Server();
    server.addService(service);
    server.serve(right);
    channel = new Channel(left);
  }
  const client = new EchoClient(channel);
  const message = form.message.value.trim() || "hello";
  const req = new EchoRequest({message, count: 3});
  const batch = [req, new EchoRequest({message: "world"})];
  const lines = [];
  const add = (role, text) => lines.push(role + "   " + text);
  const mode = form.mode.value;
  add("→", message);
  if (mode === "unary") add("←", (await client.unary(req)).message);
  if (mode === "server") {
    for await (const r of await client.serverStream(req)) add("←", r.message + " #" + r.index);
  }
  if (mode === "client") {
    add("→", "world");
    add("←", (await client.clientStream(batch)).message);
  }
  if (mode === "bidi") {
    // Send the second request only after the first response.
    let next;
    const ready = new Promise(resolve => { next = resolve; });
    async function* send() { yield req; await ready; add("→", "world"); yield batch[1]; }
    for await (const r of await client.bidi(send())) { add("←", r.message); next(); }
  }
  return lines.join("\n");
}

form.addEventListener("submit", async e => {
  e.preventDefault();
  if (button.matches(":disabled")) return;
  form.querySelector("fieldset").disabled = true;
  status.textContent = "Connecting";
  output.textContent = "Opening a local DataChannel…";
  let timer, a, b;
  try {
    a = new RTCPeerConnection({iceServers: []});
    b = new RTCPeerConnection({iceServers: []});
    const timeout = new Promise((_, reject) => { timer = setTimeout(reject, 12000); });
    output.textContent = await Promise.race([run(a,b), timeout]);
    status.textContent = "RPC complete";
  } catch {
    status.textContent = "Unavailable";
    output.textContent = "Could not finish the WebRTC call. Try the in-memory Echo lesson in the generator.";
  } finally {
    clearTimeout(timer);
    a?.close();
    b?.close();
    form.querySelector("fieldset").disabled = false;
  }
});
button.disabled = false;
