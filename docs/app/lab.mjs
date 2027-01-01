import { Channel } from "./assets/runtime/js/channel.js";
import { connectDuplexChannel } from "./assets/runtime/js/connectmux.js";
import { Server } from "./assets/runtime/js/server.js";
import { EchoClient, createEchoService } from "./gen/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "./gen/echo_pb.js";

const $ = id => document.getElementById(id);
const room = new URLSearchParams(location.hash.slice(1)).get("peer");
if (room && new URLSearchParams(location.hash.slice(1)).get("transport") === "connect") {
  $("protocol").value = "connect";
}
const me = room ? "red" : "blue";
const other = room ? "blue" : "red";
const maxFile = 256 * 1024;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let current;
function log(message, attachment) {
  const row = document.createElement("div");
  row.textContent = message;
  if (attachment) row.append(attachment);
  const list = $("activity");
  list.prepend(row);
  if (list.childElementCount > 50) {
    const link = list.lastChild.querySelector("a");
    if (link) URL.revokeObjectURL(link.href);
    list.lastChild.remove();
  }
}
function move(id, value) {
  $(id).style.left = Math.min(100, Math.max(0, Number(value))) + "%";
  $("positions").textContent = "Blue " + $("blue").style.left + " · Red " + $("red").style.left;
}
function enable(on) {
  for (const el of [...$("apps").elements, $("position")]) el.disabled = !on;
}
function end(message) {
  const s = current;
  current = null;
  if (s) {
    clearInterval(s.interval);
    clearTimeout(s.timeout);
    s.bus.close();
    s.dc?.close();
    s.pc.close();
  }
  enable(false);
  $("state").textContent = message;
  $("stop").disabled = true;
  $("connect").disabled = false;
  $("protocol").disabled = Boolean(room);
  $("ice").textContent = "Closed";
  $("path").textContent = $("rate").textContent = "Offline";
}
function problem(e) {
  log(e.message);
  $("state").textContent = "Check delivery settings, then reconnect if needed.";
}
function handlers(s) {
  return {
    async unary(req) {
      const data = JSON.parse(req.message);
      if (data.move !== undefined) move(other, data.move);
      if (data.chat) log("Peer · " + data.chat);
      return new EchoResponse({ message: data.chat ? "echo: " + data.chat : "OK" });
    },
    async *serverStream() {
      for (let i = 0; i < 5 && current === s; i++) {
        yield new EchoResponse({ message: "Buffered bytes " + s.dc.bufferedAmount, index: i });
        await pause(300);
      }
    },
    async clientStream(stream) {
      let name, size = 0;
      const chunks = [];
      for await (const req of stream) {
        if (name === undefined) { name = req.message; continue; }
        const chunk = Uint8Array.from(atob(req.message), c => c.charCodeAt(0));
        size += chunk.length;
        if (size > maxFile) throw new Error("File too large");
        chunks.push(chunk);
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(chunks, { type: "application/octet-stream" }));
      link.download = name;
      link.textContent = "Download " + name;
      log("Received " + size + " bytes · ", link);
      return new EchoResponse({ message: "Sent " + size + " bytes" });
    },
    async *bidi(stream) { for await (const req of stream) yield new EchoResponse({ message: req.message }); },
  };
}

// Preserve ordered delivery. Loss here simulates a missing application frame.
function transport(dc) {
  let due = 0;
  return new Proxy(dc, {
    set(target, key, value) { target[key] = value; return true; },
    get(target, key) {
      if (key === "send") return bytes => {
        if (Math.random() * 100 < Number($("loss").value)) { log("Dropped outbound frame"); return; }
        const now = performance.now();
        due = Math.max(due, now + Math.min(2000, Number($("delay").value)));
        setTimeout(() => { if (dc.readyState === "open") dc.send(bytes); }, due - now);
      };
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function inspect(s) {
  const report = await s.pc.getStats();
  if (current !== s) return;
  const all = [...report.values()];
  const pair = report.get(all.find(r => r.type === "transport")?.selectedCandidatePairId) ||
    all.find(r => r.type === "candidate-pair" && r.nominated && r.state === "succeeded");
  if (pair) {
    const local = report.get(pair.localCandidateId);
    const remote = report.get(pair.remoteCandidateId);
    const relay = [local, remote].some(c => c?.candidateType === "relay");
    $("path").textContent = [local?.candidateType, "→", remote?.candidateType, local?.protocol,
      relay ? "relay" : "direct", pair.currentRoundTripTime == null ? "" :
      Math.round(pair.currentRoundTripTime * 1000) + " ms ICE RTT"].join(" ");
  } else $("path").textContent = "Candidate details unavailable";
  const channel = all.find(r => r.type === "data-channel") || pair;
  if (!channel) { $("rate").textContent = "Unavailable"; return; }
  const bytes = channel.bytesSent + channel.bytesReceived;
  const now = performance.now();
  if (s.last) $("rate").textContent = Math.round((bytes - s.last.bytes) * 1000 / (now - s.last.now)) +
    " B/s · " + bytes + " B total" + (channel === pair ? " (ICE pair)" : "");
  s.last = { bytes, now };
}
function attach(s, dc) {
  s.dc = dc;
  dc.binaryType = "arraybuffer";
  dc.onclose = () => { if (current === s) end("Peer disconnected. Open a new connection."); };
  function start() {
    if (current !== s) return;
    clearTimeout(s.timeout);
    const service = createEchoService(handlers(s));
    let channel;
    if (s.protocol === "connect") {
      channel = connectDuplexChannel(transport(dc), service, { creator: !room });
    } else {
      channel = new Channel(transport(dc), { parity: room ? "even" : "odd" });
      const server = new Server();
      server.addService(service);
      server.serve(channel.endpoint);
    }
    log("Transport · " + s.protocol);
    s.client = new EchoClient(channel);
    $("state").textContent = "Connected";
    enable(true);
    const update = () => inspect(s).catch(e => log(e.message));
    update();
    s.interval = setInterval(update, 1000);
  }
  // Incoming channels may already be open, or report open twice.
  if (dc.readyState === "open") start();
  else dc.addEventListener("open", start, { once: true });
}
async function start() {
  const id = room || crypto.randomUUID();
  const bus = new BroadcastChannel("grpc-dc." + id);
  const pc = new RTCPeerConnection({ iceServers: [] });
  const s = current = { bus, pc, protocol: $("protocol").value };
  $("protocol").disabled = true;
  $("state").textContent = "Connecting…";
  $("stop").disabled = false;
  $("connect").disabled = true;
  $("connect").textContent = "Reconnect";
  s.timeout = setTimeout(() => end("Timed out. Allow local WebRTC and pop-ups, then reconnect."), 20000);
  pc.oniceconnectionstatechange = () => {
    if (current !== s) return;
    $("ice").textContent = pc.iceConnectionState;
    if (pc.iceConnectionState === "failed") end("ICE failed. Check browser WebRTC permissions.");
  };
  pc.ondatachannel = e => attach(s, e.channel);
  pc.onicecandidate = e => { if (e.candidate && current === s) bus.postMessage({ ice: e.candidate.toJSON() }); };
  const pending = [];
  bus.onmessage = async ({ data }) => {
    if (current !== s) return;
    try {
      if (data.ice) {
        if (!pc.remoteDescription) pending.push(data.ice);
        else await pc.addIceCandidate(data.ice);
        return;
      }
      if (data.ready) attach(s, pc.createDataChannel(s.protocol));
      else {
        await pc.setRemoteDescription(data);
        for (const ice of pending.splice(0)) await pc.addIceCandidate(ice);
        if (data.type === "answer") return;
      }
      await pc.setLocalDescription();
      bus.postMessage(pc.localDescription.toJSON());
    } catch (e) { if (current === s) end("Signaling failed. " + e.message); }
  };
  if (room) bus.postMessage({ ready: true });
  else window.open("lab.html#peer=" + id + "&transport=" + s.protocol, "_blank", "noopener");
}

async function call(fn) {
  const s = current;
  const begin = performance.now();
  try {
    const result = await fn(s.client);
    if (s !== current) return;
    $("duration").textContent = (performance.now() - begin).toFixed(1) + " ms";
    if (result?.message) log(result.message);
  } catch (e) { if (current === s) problem(e); }
}
const request = obj => new EchoRequest({ message: JSON.stringify(obj) });
$("apps").onsubmit = e => {
  e.preventDefault();
  call(client => client.unary(request({ chat: $("chat").value }), { timeout: 5000 }));
};
$("position").oninput = () => {
  const value = Number($("position").value);
  move(me, value);
  call(client => client.unary(request({ move: value }), { timeout: 5000 }));
};
$("sample").onclick = () => call(async client => {
  for await (const sample of await client.serverStream(request({}), { timeout: 8000 })) {
    log("Sample " + (sample.index + 1) + " · " + sample.message);
  }
});
$("bidi").onclick = () => call(async client => {
  async function* requests() {
    for (const text of ["one", "two", "three"]) {
      yield new EchoRequest({ message: text });
      await pause(100);
    }
  }
  for await (const reply of await client.bidi(requests(), {timeout: 5000})) {
    log("Bidi · " + reply.message);
  }
});
$("upload").onclick = () => call(async client => {
  const file = $("file").files[0];
  if (!file || file.size > maxFile) throw new Error("Choose a file up to 256 KiB.");
  async function* chunks() {
    yield new EchoRequest({ message: file.name });
    const bytes = new Uint8Array(await file.arrayBuffer());
    for (let i = 0; i < bytes.length; i += 8192) {
      yield new EchoRequest({ message: btoa(String.fromCharCode(...bytes.subarray(i, i + 8192))) });
    }
  }
  return client.clientStream(chunks(), { timeout: 10000 });
});
$("clear").onclick = () => { $("delay").value = $("loss").value = 0; };
$("stop").onclick = () => end("Disconnected");
$("connect").onclick = () => start().catch(e => end("Cannot open WebRTC. " + e.message));
window.addEventListener("pagehide", () => end("Disconnected"));
enable(false);
move(me, 50);
move(other, 50);
if (room) {
  $("role").textContent = "Peer";
  $("connect").hidden = true;
  $("connect").onclick();
}
