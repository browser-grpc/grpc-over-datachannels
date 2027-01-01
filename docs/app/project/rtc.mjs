// SDP goes through the application host. RPC traffic uses a dedicated
// ordered DataChannel. Both browser and native endpoints share this protocol.
import {checkServerReady,readSetupByte,readSetupJson,sendServerReady,withinSetup,waitForReady} from "../assets/runtime/js/setup.js";

const browser=typeof RTCPeerConnection!=="undefined";
const PROBE=0;
const LEGACY_READY_GRACE_MS=10;
const HANDSHAKE_RETRY_MS=3000;
async function open(ice,signal) {
  if (!browser) {
    const {Peer}=await import("../native/rtc/peer.mjs");
    signal.throwIfAborted();
    const peer=await Peer.create({turnServers:ice});
    return {
      offer:()=>peer.createOffer(),
      accept:sdp=>peer.handleOffer(sdp),
      finish:sdp=>peer.handleAnswer(sdp),
      async channel(initiator) {
        const endpoint=await peer.connect();
        if (initiator) return endpoint.openChannel({label:"rpc"});
        return new Promise(resolve=>endpoint.onchannel=resolve);
      },
      close:()=>peer.close(),
    };
  }
  const pc=new RTCPeerConnection({iceServers:ice});
  let dc,ready;
  const incoming=new Promise(resolve=>pc.ondatachannel=e=>resolve(e.channel));
  async function local() {
    await pc.setLocalDescription();
    await waitForReady(pc,"icegatheringstatechange",()=>pc.iceGatheringState==="complete",signal);
    return pc.localDescription.sdp;
  }
  return {
    offer(){
      dc=pc.createDataChannel("rpc");
      // The remote browser can send its readiness frame before the local
      // description promise settles. Arm this before exchanging the offer.
      ready=readSetupByte(dc,signal);
      return local();
    },
    ready:()=>ready,
    async accept(sdp,probe){
      // The probe can arrive while the HTTP reply is still pending.
      if (probe) ready=incoming.then(ch=>readSetupByte(ch,signal));
      await pc.setRemoteDescription({type:"offer",sdp});
      signal.throwIfAborted();
      return local();
    },
    finish:sdp=>pc.setRemoteDescription({type:"answer",sdp}),
    async channel(initiator){
      const ch=initiator?dc:await incoming;
      await waitForReady(ch,"open",()=>ch.readyState==="open",signal);
      return ch;
    },
    close:()=>pc.close(),
  };
}

export async function signal(base,route,body={},signal) {
  const res=await fetch(base+(route==="offer"?"/grpc-dc/signal":"/signal/"+route),{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify(body),signal,redirect:"error"});
  if (!res.ok) throw Error("Signaling failed ("+res.status+"). Check that the server is listening.");
  const result=await readSetupJson(res,signal);
  if (!result) throw Error("Invalid signaling response");
  return result;
}

// ICE gathering and channel open can stall before the RPC has a transport.
// Cover the entire negotiation with the caller's signal.
async function negotiate(ice,signal,setup) {
  let peer;
  try {
    return await withinSetup({signals:[signal]},async ({signal:limit,step})=>{
      // A native peer can finish initializing after the deadline.
      const opened=await open(ice,limit);
      if (limit.aborted) { opened.close();limit.throwIfAborted(); }
      peer=opened;
      return step(()=>setup(peer));
    });
  } catch (error) { peer?.close();throw error; }
}

// Only retry a stalled browser handshake, never a signaling rejection,
// explicit cancellation or a call. All attempts share the original deadline.
export async function dial(base,ice,attach,signalAbort,{browserServer=false}={}) {
  const stalled=new Error("Browser handshake stalled");
  let firstWaitedForLegacy=false;
  async function attempt(index) {
    const control=new AbortController();
    const limit=AbortSignal.any([signalAbort,control.signal]);
    const retry=()=>control.abort(stalled);
    let timer;
    try {
      if (index===0 && (browser || browserServer)) timer=setTimeout(retry,HANDSHAKE_RETRY_MS);
      return await negotiate(ice,limit,async peer=>{
        const offer=await peer.offer();
        limit.throwIfAborted();
        const {sdp,ready,readyProbe}=await signal(base,"offer",
          {type:"offer",sdp:offer,ready:true,...(browserServer?{readyProbe:true}:{})},limit);
        limit.throwIfAborted();
        await peer.finish(sdp);
        limit.throwIfAborted();
        const dc=await peer.channel(true);
        limit.throwIfAborted();
        // Wait for the server to install its handlers before sending the first frame.
        if (ready) {
          // The answering browser can report open before its first send is
          // deliverable. Confirm both directions before attaching the RPC stack.
          const marker=peer.ready?.() ?? readSetupByte(dc,limit);
          if (browserServer && readyProbe===true) dc.send(Uint8Array.of(PROBE));
          else if (browserServer && ready===true) {
            // An older browser can send its only marker before delivery is
            // possible, even on a second channel. Permit one final offer
            // only if both channels opened and waited for that legacy byte.
            if (index===0) firstWaitedForLegacy=true;
            else if (index===1 && firstWaitedForLegacy) timer=setTimeout(retry,HANDSHAKE_RETRY_MS);
          }
          checkServerReady(await marker);
        }
        limit.throwIfAborted();
        return {dc,close:peer.close};
      });
    } finally { clearTimeout(timer); }
  }
  let link;
  for (let index=0; ; index++) {
    try { link=await attempt(index); break; }
    catch (error) {
      signalAbort.throwIfAborted();
      if (error!==stalled || index===2) throw error;
    }
  }
  try {
    signalAbort.throwIfAborted();
    return {call:attach(link.dc),close:link.close};
  } catch (error) { link.close();throw error; }
}

export function answer(sdp,ice,attach,reply,notify=true,stop,readyProbe=false) {
  const probe=browser && notify && readyProbe===true;
  const deadline=AbortSignal.timeout(30000);
  const limit=stop?AbortSignal.any([deadline,stop]):deadline;
  return negotiate(ice,limit,async peer=>{
    const response=await peer.accept(sdp,probe);
    limit.throwIfAborted();
    await reply(response,limit,probe);
    limit.throwIfAborted();
    const dc=await peer.channel(false);
    if (probe && await peer.ready()!==PROBE) throw Error("Missing client readiness probe");
    // Legacy callers wait silently for our first byte. Chromium can lose a
    // send in the datachannel task, even from the open listener. Allow a
    // short grace period inside the existing deadline for the peer to open.
    // A negotiated probe already confirms startup and needs no delay.
    if (browser && notify && !probe) {
      await new Promise(resolve=>setTimeout(resolve,LEGACY_READY_GRACE_MS));
      if (dc.readyState!=="open") throw Error("Data channel closed before readiness");
    }
    limit.throwIfAborted();
    attach(dc,peer.close);
    dc.addEventListener("close",peer.close);
    if (notify) sendServerReady(dc);
    return peer.close;
  });
}
