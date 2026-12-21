// Explicit gateway only. No LAN discovery or automatic changes to routers.
// MAP and NAT-PMP need independent leases for TCP and UDP.
import dgram from "node:dgram";
import net from "node:net";
import {once} from "node:events";
import {randomBytes} from "node:crypto";
import {check,endpoint,usable} from "./directory.mjs";
import {StunMessage,decodeMappedAddress} from "../../webrtc/js/stun.js";

function roundTrip(socket,packet) {
  return new Promise((resolve,reject)=>{
    const finish=(fn,value)=>{
      clearTimeout(timer);
      socket.off("error",fail);
      socket.off("message",receive);
      fn(value);
    };
    const receive=msg=>finish(resolve,msg);
    const fail=()=>finish(reject,Error("No gateway reply"));
    const timer=setTimeout(fail,1200);
    socket.once("message",receive).once("error",fail);
    socket.send(packet);
  });
}
export async function mapPort(config,protocol,port,nonce,lifetime) {
  const socket=dgram.createSocket("udp4");
  const {host,port:gatewayPort}=endpoint(config.gateway);
  try {
    socket.connect(gatewayPort,host);
    await once(socket,"connect");
    const address=socket.address().address;
    if(config.discovery==="pcp") {
      const map=Buffer.alloc(60);
      map[0]=2; map[1]=1;
      map.writeUInt32BE(lifetime,4);
      map.writeUInt16BE(65535,18);
      map.set(address.split(".").map(Number),20);
      map.set(nonce,24);
      map[36]=protocol==="udp"?17:6;
      map.writeUInt16BE(port,40);
      map.writeUInt16BE(port,42);
      const reply=await roundTrip(socket,map);
      check(reply.length>=60 && reply.readUInt16BE(0)===0x0281 && !reply[3] &&
        reply.subarray(24,42).equals(map.subarray(24,42)) &&
        reply.subarray(44,56).equals(map.subarray(8,20)),"Bad PCP MAP reply");
      return {addr:reply.subarray(56,60).join(".")+":"+reply.readUInt16BE(42),ttl:reply.readUInt32BE(4)};
    }
    const info=await roundTrip(socket,Buffer.alloc(2));
    check(info.length===12 && info.readUInt32BE()===0x00800000,"Bad NAT-PMP address");
    const map=Buffer.alloc(12);
    map[1]=protocol==="udp"?1:2;
    map.writeUInt16BE(port,4);
    map.writeUInt16BE(lifetime?port:0,6);
    map.writeUInt32BE(lifetime,8);
    const reply=await roundTrip(socket,map);
    check(reply.length===16 && reply.readUInt16BE(0)===128+map[1] && !reply.readUInt16BE(2) &&
      reply.readUInt16BE(8)===port,"Bad NAT-PMP mapping");
    return {addr:info.subarray(8).join(".")+":"+reply.readUInt16BE(10),ttl:reply.readUInt32BE(12)};
  } finally {socket.close();}
}

// Some platforms reject an outbound connection from a listening port.
// Never silently substitute an ephemeral source port as a listener mapping.
export class TcpBinding {
  constructor(addr,localAddress,localPort) {
    this.target={...endpoint(addr),localAddress,localPort};
    this.socket=null;
  }
  close() {
    this.socket?.destroy();
    this.socket=null;
  }
  refresh() {
    const msg=new StunMessage(1);
    return new Promise(resolve=>{
      const socket=this.socket ||= net.connect(this.target);
      let pending=Buffer.alloc(0);
      const timeout=setTimeout(()=>finish(null),1800);
      const failed=()=>finish(null);
      const finish=value=>{
        clearTimeout(timeout);
        socket.off("data",read).off("close",failed).off("error",failed);
        if(!value || socket.localPort!==this.target.localPort) {
          this.close();
          return resolve(null);
        }
        resolve(value);
      };
      const read=chunk=>{
        pending=Buffer.concat([pending,chunk]);
        if(pending.length>2048) return failed();
        const reply=StunMessage.decode(pending);
        if(reply && reply.type===257 && reply.transactionId.equals(msg.transactionId)) {
          const a=decodeMappedAddress(reply,true);
          finish(a && net.isIPv4(a.address)?a.address+":"+a.port:null);
        }
      };
      if(!socket.listenerCount("error")) {
        const retire=()=>{ if(this.socket===socket) this.close(); };
        socket.on("error",retire).on("close",retire);
      }
      socket.on("data",read).once("close",failed).once("error",failed);
      socket.write(msg.encode());
    });
  }
}

export class Mapper {
  constructor(c,net) {
    this.c=c; this.net=net;
    this.leases={};this.nonce={udp:randomBytes(12),tcp:randomBytes(12)};
  }
  async lease(kind) {
    const t=Date.now();
    if(this.leases[kind]?.renew>t) return this.leases[kind].addr;
    const result=await mapPort(this.c,kind,this.net.port,this.nonce[kind],Math.max(120,this.c.ttl*2));
    check(result.ttl>2*this.c.heartbeat,"Short gateway lease");
    this.leases[kind]={...result,renew:t+result.ttl*500};
    return result.addr;
  }
  async discover() {
    const c=this.c, port=this.net.port;
    if(["pcp","pmp"].includes(c.discovery)) {
      const [udp,tcp]=await Promise.all(["udp","tcp"].map(k=>this.lease(k).catch(()=>null)));
      return {udp,tcp};
    }
    if(c.discovery==="static" || (!c.stun.length && !c.tcpStun))
      return {udp:c.udp || c.host+":"+port,tcp:c.tcp || c.host+":"+port};
    const replies=await Promise.all(c.stun.map(s=>this.net.binding(s)));
    const unique=[...new Set(replies.filter(Boolean))];
    if(c.tcpStun && !this.tcp) this.tcp=new TcpBinding(c.tcpStun,c.host,port);
    const mapped=await this.tcp?.refresh();
    const host=unique.length && endpoint(unique[0]).host;
    this.divergent=unique.length>1;
    return {udp:c.udp || (unique.length===1?unique[0]:null),
      tcp:c.tcp || mapped || (host?host+":"+port:null)};
  }
  async candidates() {
    const a=await this.discover();
    for(const k of ["tcp","udp"]) if(!a[k] || !usable(a[k],this.c.local)) delete a[k];
    return a;
  }
  reset() {this.tcp?.close();for (const v of Object.values(this.leases)) v.renew=0;}
  async close() {
    this.tcp?.close();
    await Promise.allSettled(Object.keys(this.leases).map(k=>mapPort(this.c,k,this.net.port,this.nonce[k],0)));
  }
}
