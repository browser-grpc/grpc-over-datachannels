// The returned transport has no RPC framing. Only setup is retried.
import {openRendezvousTransport} from "../../js/src/rendezvous.js";
import {decodeInvite,now} from "./invite.mjs";

function pause(ms,signal) {
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const timer=setTimeout(()=>{signal?.removeEventListener("abort",abort);resolve();},ms);
    function abort(){clearTimeout(timer);reject(signal.reason);}
    signal?.addEventListener("abort",abort,{once:true});
  });
}

// Each path starts a fresh peer. The first open channel wins before any RPC.
// TURN is supplied locally, never by an invitation.
export async function connectInvite(text,options={}) {
  const invite=decodeInvite(text);
  const {two=false,turn=[],signal}=options;
  if(!Array.isArray(turn) || turn.some(s=>!s?.urls || ![s.urls].flat().every(u=>
      typeof u==="string" && /^turns?:[^\s]+$/.test(u)))) throw Error("Expected local TURN settings");
  const paths=[];
  if(invite.ipv6) paths.push(["IPv6",invite.ipv6,false]);
  if(!two || invite.ipv6 || options.auto) paths.push([invite.descriptor.host.includes(":")?"IPv6":"IPv4",invite.descriptor,false]);
  if(two) paths.push(["return",invite.descriptor,true]);
  if(turn.length) paths.push(["TURN",invite.descriptor,false]);
  for(const [i,[route,descriptor,reply]] of paths.entries()) {
    signal?.throwIfAborted();
    const intermediate=i<paths.length-1;
    try {
      return await dial(text,{...options,descriptor,two:reply,route,
        retries:intermediate?0:options.retries,quick:intermediate && !reply});
    } catch(error) {
      if(!intermediate || !error.routeFailure || signal?.aborted) throw error;
    }
  }
}

async function dial(text,{two=false,seconds=120,retries=2,signal,turn,route,descriptor,quick,
  stun="stun:stun.l.google.com:19302",onCandidate,onAttempt,open=openRendezvousTransport}={}) {
  if(!Number.isInteger(seconds) || seconds<10 || seconds>300 ||
     !Number.isInteger(retries) || retries<0 || retries>4) throw Error("Use 10–300 seconds and 0–4 retries.");
  if(two && !/^stun:[a-z0-9.-]+:\d{1,5}$/i.test(stun)) throw Error("Expected a STUN server");
  for(let attempt=0;;attempt++) {
    signal?.throwIfAborted();
    const invite=decodeInvite(text);
    if(two && invite.descriptor.host.includes(":")) throw Error("Return codes require IPv4");
    // A dual invitation has a separately pinned IPv4 listener ready to try.
    // Keep the full budget for IPv6-only invitations and manual replies.
    const budget=two?seconds*1000:!quick?12000:route==="IPv6" && invite.ipv6?1200:4000;
    const timeoutMs=Math.min((invite.expires-now())*1000,budget);
    const begin=performance.now();
    onAttempt?.(attempt,timeoutMs,route);
    let sent=false;
    try {
      const {peer,dataChannel}=await open(descriptor,{
        signal,timeoutMs,iceServers:two?[{urls:stun}]:route==="TURN"?turn:[],
        iceTransportPolicy:route==="TURN"?"relay":"all",
        onCandidate(c) {
          if(!two || sent || c.type!=="srflx" || c.protocol!=="udp" || !c.address?.includes(".")) return;
          // Dual-homed clients may report the server's own home NAT first.
          // Keep gathering until we have an endpoint the listener can use.
          if(c.address===invite.descriptor.host || c.port<1024) return;
          sent=true;
          onCandidate?.(invite,c,attempt);
        },
      });
      if(signal?.aborted || now()>=invite.expires) {
        peer.close();
        throw Error("Invitation expired or canceled");
      }
      return {peer,dataChannel,route,expires:invite.expires,setupMs:Math.round(performance.now()-begin),close:()=>peer.close()};
    } catch(error) {
      if(!error.routeFailure || attempt>=retries || signal?.aborted) throw error;
      await pause(500*2**attempt,signal);
    }
  }
}

// A disconnected path can recover on its own. Wait briefly before redialing.
// Do not replay application messages or carry a token to a new invitation.
export function watchLink(link,redial,graceMs=2500) {
  const {peer,dataChannel}=link;
  let timer,done=false;
  // Safari need not dispatch an event when close() is called locally.
  const poll=setInterval(()=>{
    if(dataChannel.readyState==="closed" || peer.signalingState==="closed" ||
      ["failed","closed"].includes(peer.connectionState)) lost();
  },1000);
  function detach() {
    done=true;
    clearInterval(poll);
    clearTimeout(timer);
    peer.removeEventListener("connectionstatechange",changed);
    dataChannel.removeEventListener("close",lost);
    globalThis.removeEventListener?.("online",changed);
  }
  function lost(){if(!done) {detach();redial();}}
  function changed() {
    clearTimeout(timer);
    if(["failed","closed"].includes(peer.connectionState)) lost();
    else if(peer.connectionState==="disconnected") timer=setTimeout(lost,graceMs);
  }
  peer.addEventListener("connectionstatechange",changed);
  dataChannel.addEventListener("close",lost);
  globalThis.addEventListener?.("online",changed);
  if(dataChannel.readyState==="closed") queueMicrotask(lost);
  else changed();
  return detach;
}
