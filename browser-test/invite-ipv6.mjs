// Count connectivity evidence only. Keep both public addresses out of reports.
import {lookup} from "node:dns/promises";
import {isIPv6} from "node:net";
import {StunMessage,decodeMappedAddress} from "../webrtc/js/stun.js";
import {synthesizeRendezvousOffer} from "../js/src/rendezvous.js";
import {decodeInvite} from "../examples/rendezvous/invite.mjs";

export async function ipv6Check(socket,code,{local=false}={}) {
  const {address,port}=socket.address();
  const servers=local?[]:await Promise.allSettled(["stun.l.google.com","stun.cloudflare.com"].map(async (host,index)=>{
    const {address:ip}=await lookup(host,{family:6});
    return {ip,port:index?3478:19302};
  }));
  const targets=servers.filter(s=>s.status==="fulfilled").map(s=>s.value);
  const matches=await Promise.all(targets.map(({ip,port:dest})=>new Promise(resolve=>{
    const request=new StunMessage(1);
    const done=value=>{clearTimeout(timer);socket.off("message",receive);resolve(value);};
    const timer=setTimeout(()=>done(false),3500);
    function receive(buf,from) {
      if(from.port!==dest || from.address!==ip || !buf.subarray(8,20).equals(request.transactionId)) return;
      const msg=StunMessage.decode(buf);
      const mapped=msg?.type===257 && decodeMappedAddress(msg,true);
      if(mapped && isIPv6(mapped.address)) done(mapped.port===port && mapped.address===address);
    }
    socket.on("message",receive);
    socket.send(request.encode(),dest,ip,e=>{if(e) done(false);});
  })));
  const descriptor=decodeInvite(code).descriptor;
  let incoming=0,authenticated=0,dtls=0;
  const receive=buf=>{
    if(buf.length>=13 && buf[0]===22) dtls++;
    if(buf.length>=20 && buf.readUInt16BE(0)===1 && buf.readUInt32BE(4)===0x2112a442) {
      incoming++;
      if(StunMessage.decode(buf)?.checkIntegrity(buf,descriptor.icePwd)) authenticated++;
    }
  };
  socket.on("message",receive);
  if(!local) console.error("IPv6 listener public STUN confirmations",matches.filter(Boolean).length,"of",targets.length);
  return {requests:()=>incoming,evidence:()=>({authenticated,dtls,local}),
    options:{sdp:synthesizeRendezvousOffer(descriptor),
      urls:targets.map(t=>"stun:["+t.ip+"]:"+t.port)}};
}

// This function is also executed as source in the USB-connected Safari tab.
export async function checkBrowserV6({sdp,urls,prime=false}) {
  const result={globalCandidate:false,stunResponse:false,opened:false,iceErrors:[]};
  let pc;
  try {
    pc=new RTCPeerConnection({iceServers:urls.map(url=>({urls:url}))});
    pc.onicecandidateerror=e=>{if(result.iceErrors.length<4) result.iceErrors.push(e.errorCode);};
    const ports=new Set();
    pc.onicecandidate=({candidate:c})=>{
      if(c?.address?.includes(":") && /^[23]/.test(c.address)) {
        result.globalCandidate=true;
        if(prime && !ports.has(c.port) && ports.size<3) {
          ports.add(c.port);
          fetch(location.pathname+"/v6",{method:"POST",body:JSON.stringify([c.address,c.port])})
            .then(res=>{if(res.ok) result.primed=true;}).catch(()=>{});
        }
      }
      if(c?.type==="srflx" && c.address?.includes(":")) result.stunResponse=true;
    };
    const dc=pc.createDataChannel("grpc");
    const opened=new Promise(resolve=>{dc.onopen=()=>{result.opened=true;resolve();};});
    await pc.setRemoteDescription({type:"offer",sdp});
    await pc.setLocalDescription(await pc.createAnswer());
    let timer;
    await Promise.race([opened,new Promise(resolve=>timer=setTimeout(resolve,10000))]);
    clearTimeout(timer);
    for(const row of (await pc.getStats()).values()) {
      if(row.type==="candidate-pair" && row.requestsSent) {
        result.checks=(result.checks||0)+row.requestsSent;
        result.responses=(result.responses||0)+(row.responsesReceived||0);
      }
      if(row.type==="local-candidate" && row.address?.includes(":") && /^[23]/.test(row.address)) result.globalCandidate=true;
    }
    result.state=pc.iceConnectionState;
  } catch(e) {result.error=e.name;}
  finally {pc?.close();}
  return result;
}
