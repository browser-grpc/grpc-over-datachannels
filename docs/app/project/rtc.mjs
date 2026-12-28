// SDP goes through the application host. RPC traffic uses a dedicated
// ordered DataChannel. Both browser and native endpoints share this protocol.
const browser=typeof RTCPeerConnection!=="undefined";
async function open(ice) {
  if (!browser) {
    const {Peer}=await import("../native/rtc/peer.mjs");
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
    if (pc.iceGatheringState!=="complete") await new Promise(resolve=>pc.onicegatheringstatechange=()=>{
      if (pc.iceGatheringState==="complete") resolve();
    });
    return pc.localDescription.sdp;
  }
  return {
    offer(){
      dc=pc.createDataChannel("rpc");
      // The remote browser can send its readiness frame before the local
      // description promise settles. Arm this before exchanging the offer.
      ready=new Promise(resolve=>dc.addEventListener("message",resolve,{once:true}));
      return local();
    },
    ready:()=>ready,
    async accept(sdp){await pc.setRemoteDescription({type:"offer",sdp});return local();},
    finish:sdp=>pc.setRemoteDescription({type:"answer",sdp}),
    async channel(initiator){
      const ch=initiator?dc:await incoming;
      if (ch.readyState!=="open") await new Promise(resolve=>ch.addEventListener("open",resolve,{once:true}));
      return ch;
    },
    close:()=>pc.close(),
  };
}

export async function signal(base,route,body={},signal) {
  const res=await fetch(base+(route==="offer"?"/grpc-dc/signal":"/signal/"+route),{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify(body),signal,redirect:"error"});
  if (!res.ok) throw Error("Signaling failed ("+res.status+"). Check that the server is listening.");
  return res.json();
}

// ICE gathering and channel open can stall before the RPC has a transport.
// Cover the entire negotiation with the caller's signal.
async function negotiate(ice,signal,setup) {
  signal.throwIfAborted();
  const peer=await open(ice);
  let cancel;
  const stopped=new Promise((_,reject)=>{cancel=()=>reject(signal.reason);});
  signal.addEventListener("abort",cancel,{once:true});
  try {
    signal.throwIfAborted();
    return await Promise.race([setup(peer),stopped]);
  } catch (e) { peer.close();throw e; }
  finally { signal.removeEventListener("abort",cancel); }
}

// Only retry a stalled browser handshake, never a signaling rejection,
// explicit cancellation or a call. Both peers share the original deadline.
export async function dial(base,ice,attach,signalAbort) {
  const stalled=new Error("Browser handshake stalled");
  async function attempt(retry) {
    const control=new AbortController();
    const limit=retry?AbortSignal.any([signalAbort,control.signal]):signalAbort;
    let timer;
    try {
      if (retry) timer=setTimeout(()=>control.abort(stalled),3000);
      return await negotiate(ice,limit,async peer=>{
        const offer=await peer.offer();
        limit.throwIfAborted();
        const {sdp,ready}=await signal(base,"offer",{type:"offer",sdp:offer,ready:true},limit);
        limit.throwIfAborted();
        await peer.finish(sdp);
        limit.throwIfAborted();
        const dc=await peer.channel(true);
        // Wait for the server to install its handlers before sending the first frame.
        if (ready) await (peer.ready?.() ?? new Promise(resolve=>dc.addEventListener("message",resolve,{once:true})));
        limit.throwIfAborted();
        return {dc,close:peer.close};
      });
    } finally { clearTimeout(timer); }
  }
  let link;
  try { link=await attempt(browser); }
  catch (error) {
    signalAbort.throwIfAborted();
    if (error!==stalled) throw error;
    link=await attempt(false);
  }
  try {
    signalAbort.throwIfAborted();
    return {call:attach(link.dc),close:link.close};
  } catch (error) { link.close();throw error; }
}

export function answer(sdp,ice,attach,reply,notify=true,stop) {
  const deadline=AbortSignal.timeout(30000);
  const limit=stop?AbortSignal.any([deadline,stop]):deadline;
  return negotiate(ice,limit,async peer=>{
    const response=await peer.accept(sdp);
    limit.throwIfAborted();
    await reply(response,limit);
    limit.throwIfAborted();
    const dc=await peer.channel(false);
    limit.throwIfAborted();
    attach(dc,peer.close);
    dc.addEventListener("close",peer.close);
    if (notify) dc.send(new Uint8Array([1]));
    return peer.close;
  });
}
