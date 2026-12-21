// Local-only fault injection for the Safari release run. No router changes.
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {qr} from "../examples/mesh/invite-media.mjs";
import {answerCode} from "../examples/rendezvous/reply.mjs";
import {StunAttribute} from "../webrtc/js/proto_gen.js";
import {encodeDual,encodeInvite} from "../examples/rendezvous/invite.mjs";
import {ipv6} from "../examples/rendezvous/routes.mjs";
import {StunMessage} from "../webrtc/js/stun.js";

async function bind(address) {
  const socket=createSocket(address.includes(":")?"udp6":"udp4");
  socket.bind(0,address);
  await once(socket,"listening");
  return socket;
}

async function image(code) {
  return (await qr.toBuffer(code,{errorCorrectionLevel:"M",scale:9})).toString("base64");
}

// Publish an owned but silent IPv6 candidate. Demand evidence of an actual
// authenticated check there, then completion on the original IPv4 listener.
export async function fallback({descriptor,expires}) {
  const host=ipv6();
  if(!host) throw Error("Safari fallback requires a local IPv6 address");
  const socket=await bind(host);
  try {
    let dropped6=0;
    socket.on("message",buf=>{
      if(buf.length>=20 && buf.readUInt16BE(0)===1 &&
         StunMessage.decode(buf)?.checkIntegrity(buf,descriptor.icePwd)) dropped6++;
    });
    const alternate={...descriptor,host,port:socket.address().port};
    return {png:await image(encodeDual(alternate,descriptor,expires)),
      report:()=>({dropped6}),close:()=>socket.close()};
  } catch(error) {socket.close();throw error;}
}

// The published socket and the two translated ports all belong to this
// fixture. Only authenticated checks from the SSH peer can create a mapping.
// No client-supplied address is ever used as a packet destination.
export async function natFault(invite,remote,listener) {
  const {descriptor,expires}=invite;
  const {host,port,icePwd}=descriptor;
  const sockets=[];
  try {
    for(let i=0;i<3;i++) sockets.push(await bind(host));
    const [front,...inside]=sockets;
    const published={...descriptor,port:front.address().port};
    const observed=Promise.withResolvers();
    let client,prior,epoch=0,dropped=0,first,delayMs,primed=false,translated=false;
    front.on("message",(buf,src)=>{
      if(src.address!==remote || src.port<1024) return;
      if(!client) {
        const msg=StunMessage.decode(buf);
        const id=msg?.attr(StunAttribute.USERNAME)?.toString();
        if(msg?.type!==1 || !id || id===prior || !msg.checkIntegrity(buf,icePwd)) return;
        client={port:src.port,id};
        if(!epoch) {
          first=performance.now();
          observed.resolve([remote,src.port]);
        }
      }
      if(client.port!==src.port) return;
      if(!primed) {dropped++;return;}
      inside[epoch].send(buf,port,host);
    });
    inside.forEach((socket,index)=>socket.on("message",(buf,src)=>{
      if(src.address!==host || src.port!==port || index!==epoch || !client) return;
      if(!primed && buf.length===20 && buf.readUInt16BE(0)===17) {
        primed=true;
        delayMs=Math.round(performance.now()-first);
      }
      if(index===1 && buf[0]===23) translated=true;
      front.send(buf,client.port,remote);
    }));
    return {socket:front,png:await image(encodeInvite(published,expires)),
      async control(command,body) {
        if(command==="mapping" && !epoch) {
          let timer;
          try {
            return JSON.stringify(await Promise.race([observed.promise,new Promise((_,reject)=>{
              timer=setTimeout(()=>reject(Error("No LAN ICE check")),7000);
            })]));
          } finally {clearTimeout(timer);}
        }
        if(command==="punch" && client && !primed && !epoch) {
          const expected=await answerCode(invite,remote,client.port);
          if(body!==expected || performance.now()-first<1500) throw Error("Invalid or early test response");
          // Prime only the fixed, local translated socket. Receive the real
          // UDP indication before opening the filter for ICE retransmissions.
          listener.send(new StunMessage(17).encode(),inside[0].address().port,host);
          return "OK";
        }
        if(command==="reset" && client && primed && epoch===0) {
          prior=client.id;
          client=null;
          epoch=1;
          return "OK";
        }
        throw Error("Unexpected test control");
      },
      report:()=>({dropped,delayMs,primed,translated}),
      close:()=>sockets.splice(0).forEach(s=>s.close())};
  } catch(error) {sockets.forEach(s=>s.close());throw error;}
}
