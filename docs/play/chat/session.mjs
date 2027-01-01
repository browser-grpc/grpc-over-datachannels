// The tab that creates the DataChannel owns odd-numbered RPC streams.
// Its partner owns even streams. Both sides are clients and servers.
import {PeerClient, createPeerService} from "./gen/session_grpc_dc.js";
import {connectDuplexChannel} from "./connectmux.js";
import {mount} from "./feature.mjs";

const status = document.querySelector("#status");
const pair = document.querySelector("#pair");
const split = document.querySelector("#split");
const peers = new Set();
let bus, timer;
function close(message) {
  clearTimeout(timer);
  bus?.close();
  for (const peer of peers) peer.close();
  peers.clear();
  for (const panel of pair.children) panel.disabled = true;
  status.textContent = message;
}
function fail(error) { close(error.message + " · Start a new session to retry."); }
function create() {
  const pc = new RTCPeerConnection({iceServers:[]});
  peers.add(pc);
  pc.onconnectionstatechange = () => {
    if (peers.has(pc) && pc.connectionState === "failed") close("Peer disconnected");
  };
  return pc;
}
function attach(dc, role, pc, expected) {
  const start = () => {
    if (!peers.has(pc)) return;
    dc.binaryType = "arraybuffer";
    const panel = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = "Peer " + role;
    const view = document.createElement("div");
    const note = document.createElement("p");
    note.setAttribute("role","status");
    panel.dataset.peer = role;
    panel.append(legend,view,note);
    let client;
    const handlers = mount(view, role, () => client, text => note.textContent=text);
    client = new PeerClient(connectDuplexChannel(dc, createPeerService(handlers), {creator:role==="A"}));
    pair.append(panel);
    if (pair.children.length === expected) {
      clearTimeout(timer);
      status.textContent = "Connected";
    }
  };
  dc.onclose = () => { if (peers.has(pc)) close("Peer left · Start a new session to reconnect."); };
  if (dc.readyState === "open") start();
  else dc.addEventListener("open", start, { once: true });
}
async function description(pc) {
  await pc.setLocalDescription();
  if (pc.iceGatheringState !== "complete") await new Promise(resolve => {
    pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==="complete") resolve();};
  });
  return pc.localDescription.toJSON();
}
async function start(role, room) {
  close("Connecting…");
  pair.replaceChildren();
  timer = setTimeout(()=>close("Connection timed out. Start a new session."),15000);
  const pc = create();
  if (role !== "B") attach(pc.createDataChannel("session"),"A",pc,role?1:2);
  if (!role) {
    const other = create();
    other.ondatachannel=e=>attach(e.channel,"B",other,2);
    await other.setRemoteDescription(await description(pc));
    await pc.setRemoteDescription(await description(other));
    return;
  }
  // One-use, same-origin signaling only. Application messages use the DataChannel.
  bus = new BroadcastChannel("grpc-dc-"+room);
  if (role === "B") pc.ondatachannel=e=>attach(e.channel,"B",pc,1);
  let offered=false;
  bus.onmessage = async ({data}) => {
    try {
      if(role==="A" && data==="ready" && !offered) {
        offered=true;
        bus.postMessage(await description(pc));
      } else if(role==="B" && data.type==="offer") {
        await pc.setRemoteDescription(data);
        bus.postMessage(await description(pc));
        bus.close();
      } else if(role==="A" && data.type==="answer") {
        await pc.setRemoteDescription(data);
        bus.close();
      }
    } catch (error) { fail(error); }
  };
  if(role==="B") bus.postMessage("ready");
}

const join = new URLSearchParams(location.hash.slice(1)).get("join");
split.hidden = !!join;
split.onclick = () => {
  const room=crypto.randomUUID();
  const other=window.open("#join="+room,"_blank");
  if(!other) { status.textContent="Allow a new tab to split this session."; return; }
  split.disabled=true;
  start("A",room).catch(fail);
};
document.querySelector("#restart").onclick=()=>location.replace(location.pathname+"?fresh="+Date.now());
addEventListener("pagehide",()=>close("Closed"));
start(join?"B":null,join).catch(fail);
