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

const isHTTP = protocol => protocol === "grpc-web" || protocol === "connect-http";

// Timeouts cover setup as well as the call. In particular, a failed ICE
// negotiation must release both peers even if no channel ever opens.
export async function withEcho(protocol, use, {measure, loopback=false, timeout=12000} = {}) {
  let a, b, timer, setupTimer;
  async function start() {
    if (isHTTP(protocol)) {
      const { httpEcho } = await import("./app/assets/discovery-http.js");
      return use(httpEcho(protocol, measure, loopback));
    }
    a = new RTCPeerConnection({iceServers:[]});
    b = new RTCPeerConnection({iceServers:[]});
    // Rapid navigations can leave both peers at ICE "new" even after
    // gathering completes. Only retry setup, before handing out a client.
    const first = await Promise.race([
      link(a, b),
      new Promise(resolve => { setupTimer = setTimeout(resolve, Math.min(3000, timeout / 2)); }),
    ]);
    clearTimeout(setupTimer);
    if (!first) {
      a.close();
      b.close();
      a = new RTCPeerConnection({iceServers:[]});
      b = new RTCPeerConnection({iceServers:[]});
    }
    const channels = first || await link(a, b);
    return use(peerClient(channels, protocol, measure));
  }
  try {
    const limit = new Promise((_, fail) => {
      timer = setTimeout(() => fail(Error("RPC timed out")), timeout);
    });
    return await Promise.race([start(), limit]);
  } finally {
    clearTimeout(timer);
    clearTimeout(setupTimer);
    a?.close();
    b?.close();
  }
}

function peerClient([left, right], protocol, measure) {
  left.binaryType = right.binaryType = "arraybuffer";
  if (measure) {
    for (const [dc, direction] of [[left,"request"],[right,"response"]]) {
      const send = dc.send.bind(dc);
      dc.send = bytes => { measure(direction, bytes.byteLength); send(bytes); };
    }
  }
  let channel;
  if (protocol === "connect") {
    connectDuplexChannel(right, service, {creator: false});
    channel = connectDuplexChannel(left, service, {creator: true});
  } else {
    const server = new Server();
    server.addService(service);
    server.serve(right);
    channel = new Channel(left);
  }
  return new EchoClient(channel);
}

async function run(client) {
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

async function runDemo(e) {
  e.preventDefault();
  if (button.matches(":disabled")) return;
  form.querySelector("fieldset").disabled = true;
  status.textContent = "Connecting";
  const protocol = form.protocol.value;
  output.textContent = isHTTP(protocol) ? "Calling the local Fetch handler…" : "Opening a local DataChannel…";
  try {
    output.textContent = await withEcho(protocol, run);
    status.textContent = "RPC complete";
  } catch (error) {
    console.error(error.message, error.stack);
    status.textContent = "Unavailable";
    output.textContent = "Could not finish the call. Try the in-memory Echo lesson in the generator.";
  } finally {
    form.querySelector("fieldset").disabled = false;
  }
}

const snippet = document.querySelector("#snippet");
function configure() {
  const http = isHTTP(form.protocol.value);
  for (const option of form.mode.options) {
    option.disabled = http && ["client","bidi"].includes(option.value);
  }
  if (form.mode.selectedOptions[0]?.disabled) form.mode.value = "server";
  document.querySelector("#route").textContent = http
    ? "Binary HTTP through a local Fetch handler. This browser client supports unary and server streaming."
    : "Two peers in this tab. Real WebRTC, local signaling.";
  if (snippet) {
    document.querySelector("#copied").textContent = "";
    document.querySelector("#copy").disabled = http;
    const url = new URL("./embed/", import.meta.url);
    url.search = new URLSearchParams({transport:form.protocol.value, mode:form.mode.value});
    snippet.textContent = http ? "Select gRPC-DC or Connect mux to generate an embed." :
      `<iframe title="grpc-dc Echo playground" src="${url.href.replaceAll("&","&amp;")}" width="100%" height="540" loading="lazy" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`;
  }
}
if (document.body.classList.contains("embed")) {
  // Sandboxed embeds cannot submit forms. Keep the same controls without
  // granting the embedding page any additional iframe permissions.
  button.type = "button";
  button.addEventListener("click", runDemo);
  form.message.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.isComposing) runDemo(e);
  });
  const params = new URLSearchParams(location.search);
  for (const [key, select] of [["transport",form.protocol], ["mode",form.mode]]) {
    if ([...select.options].some(o => o.value === params.get(key))) select.value = params.get(key);
  }
}
document.querySelector("#copy")?.addEventListener("click", async () => {
  const result = document.querySelector("#copied");
  try {
    await navigator.clipboard.writeText(snippet.textContent);
    result.textContent = "Copied";
  } catch {
    result.textContent = "Select the HTML above to copy it manually.";
  }
});
form.addEventListener("submit", runDemo);
form.addEventListener("change", configure);
configure();
button.disabled = false;
