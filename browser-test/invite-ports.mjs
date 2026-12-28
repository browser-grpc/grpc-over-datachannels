// Two short-lived, Mac-only STUN listeners on the same LAN as the RPC socket.
// Compare actual source ports on the wire, including when browsers hide them.
import {createSocket} from "node:dgram";
import {isIPv4} from "node:net";
import {StunAttribute} from "../webrtc/js/proto_gen.js";
import {once} from "node:events";
import {StunMessage,bindingSuccess} from "../webrtc/js/stun.js";

export function comparePorts(discovery,ice) {
  const ports=new Set(discovery.flatMap(seen=>[...seen]));
  const shared=[...ice].filter(port=>discovery.every(seen=>seen.has(port)));
  const disjoint=[...ice].every(port=>!ports.has(port));
  const complete=ice.size>0 && discovery.length===2 && discovery.every(seen=>seen.size>0);
  return {
    discoveryShared:discovery.length===2?[...discovery[0]].filter(p=>discovery[1].has(p)).length:0,
    discovery:discovery.map(seen=>seen.size),ice:ice.size,shared:shared.length,
    reuse:!complete?"unknown":disjoint?"none":shared.length===ice.size?"observed":"partial"
  };
}

export async function compareListeners(address,remote,listener,password) {
  const lan=ip=>isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  if(!lan(address) || !lan(remote)) throw Error("Port comparison needs private IPv4 addresses on the LAN");
  const sockets=[],seen=[new Set(),new Set()],ice=new Set();
  function receive(data,src) {
    if(src.address!==remote || data.length<20 || data.readUInt16BE(0)!==1) return;
    if(StunMessage.decode(data)?.checkIntegrity(data,password)) ice.add(src.port);
  }
  function close() {
    listener.off("message",receive);
    for(const socket of sockets.splice(0)) socket.close();
  }
  try {
    for(const ports of seen) {
      const socket=createSocket("udp4");
      sockets.push(socket);
      let remaining=32;
      socket.on("message",(data,src)=>{
        if(src.address!==remote || src.port<1024 || remaining<=0 || data.length<20 || data.length>256) return;
        const message=StunMessage.decode(data);
        if(message?.type!==1 || message.attr(StunAttribute.USERNAME)) return; // Never answer ICE checks here.
        remaining--;
        ports.add(src.port);
        socket.send(bindingSuccess(message,src,null),src.port,src.address);
      });
      socket.bind(0,address);
      await once(socket,"listening");
    }
    listener.on("message",receive);
    return {close,matches:port=>ice.has(port),urls:sockets.map(sock=>"stun:"+address+":"+sock.address().port),
      report:()=>comparePorts(seen,ice)};
  } catch(error) {close();throw error;}
}
