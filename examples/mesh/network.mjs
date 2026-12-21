import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
import {spawn} from "node:child_process";
import {once,EventEmitter} from "node:events";
import {randomBytes} from "node:crypto";
import {StunMessage,decodeMappedAddress} from "../../webrtc/js/stun.js";
import {b64,hash,endpoint,check,pageSize,peerLimit} from "./directory.mjs";

export const random=()=>b64(randomBytes(24));
const probeMagic=Buffer.from([0xf1,0x44,0x43,1]);
const max=64*1024;
// Reverse probes must finish before the signed directory response is due.
// A silently dropped probe means "unverified", even on a healthy mesh link.
const exchangeMs=5000, probeMs=1800;
// One challenge signature covers the entire ordered snapshot. Page only
// the wire representation, keeping individual frames below the control cap.
function send(socket,object) {
  const records=object.data?.records;
  if(records?.length>pageSize) {
    check(records.length<=2048);
    let offset=0;
    while(records.length-offset>pageSize) {
      writeFrame(socket,{offset,page:records.slice(offset,offset+pageSize)});
      offset+=pageSize;
    }
    object={...object,data:{...object.data,records:records.slice(offset)}};
  }
  writeFrame(socket,object);
}
function writeFrame(socket,object) {
  const data=Buffer.from(JSON.stringify(object));
  check(data.length<=max);
  const header=Buffer.alloc(4,255);
  header.writeUIntBE(data.length,1,3);
  socket.write(Buffer.concat([header,data]));
}

// A single TLS listener serves TURN streams and length-prefixed mesh control.
// 0xff cannot start either STUN or ChannelData. Never interpret a TURN
// connection as a control session after the first frame.
function frames(socket,onControl,onTurn,limit=peerLimit) {
  let pending=Buffer.alloc(0),control,pages=[];
  function receive(msg) {
    if(Object.hasOwn(msg,"page")) {
      check(msg.offset===pages.length && pages.length+pageSize<limit &&
        Array.isArray(msg.page) && msg.page.length===pageSize &&
        msg.page.every(s=>typeof s==="string" && s.length<=3072));
      pages.push(...msg.page);
      return;
    }
    if(pages.length) {
      const last=msg.data?.records;
      check(Array.isArray(last) && last.length && last.length<=pageSize);
      msg.data.records=pages.concat(last);
      pages=[];
    }
    onControl(msg);
  }
  socket.on("error",()=>socket.destroy());
  socket.setTimeout(exchangeMs,()=>socket.destroy());
  socket.on("data",chunk=>{
    try {
      pending=Buffer.concat([pending,chunk]);
      while(pending.length>=4) {
        const flag=pending[0];
        if(control===undefined) control=flag===255;
        check(control===(flag===255));
        let len,wire;
        if(control) {
          len=wire=4+pending.readUIntBE(1,3);
          check(len<=max+4);
        } else {
          check(onTurn && (flag<64 || flag>=64 && flag<=79));
          len=pending.readUInt16BE(2)+(flag<64?20:4);
          wire=(len+3)&~3;
          check(len<8192);
        }
        if(pending.length<wire) break;
        const packet=pending.subarray(0,len);
        pending=pending.subarray(wire);
        if(control) receive(JSON.parse(packet.subarray(4).toString()));
        else { socket.setTimeout(90000); onTurn(packet); }
      }
    } catch {socket.destroy();}
  });
}

export function request(address,pin,body,answer,limit=peerLimit) {
  const target=endpoint(address);
  // Public connections must match the certificate digest carried by the
  // signed invitation before any mesh metadata leaves this node.
  check(pin.length===32 || target.host.startsWith("127."));
  return new Promise((resolve,reject)=>{
    const socket=pin.length?tls.connect({...target,rejectUnauthorized:false,minVersion:"TLSv1.2"}):net.connect(target);
    const timeout=setTimeout(()=>socket.destroy(),body.probe?probeMs:exchangeMs);
    socket.on("close",()=>{ clearTimeout(timeout);reject(Error("Peer unavailable")); });
    socket.once(pin.length?"secureConnect":"connect",()=>{
      if(pin.length && !hash(socket.getPeerCertificate().raw).equals(pin)) return socket.destroy();
      send(socket,body);
    });
    let waiting=!!answer;
    frames(socket,msg=>{
      if (waiting) {
        waiting=false;
        send(socket,answer(msg));
      } else { socket.end();resolve(msg); }
    },null,limit);
  });
}

export function udpProbe(addr,nonce) {
  const {host,port}=endpoint(addr);
  return new Promise(resolve=>{
    const socket=dgram.createSocket("udp4");
    const finish=value=>{clearTimeout(timer);socket.close();resolve(value);};
    const timer=setTimeout(()=>finish(null),probeMs);
    socket.once("error",()=>finish(null));
    socket.connect(port,host,()=>{
      socket.once("message",data=>finish(b64(data)));
      socket.send(Buffer.concat([probeMagic,Buffer.from(nonce,"base64url")]));
    });
  });
}

export class Network extends EventEmitter {
  constructor(config) {
    super();
    this.c=config;
    this.waiting=new Map();
    this.probes=new Map();
    this.streams=new Map();
    this.connections=new Set();
    this.rates=new Map();
    this.rejected=0;
    this.usage={used:0,bytes:0,denied:0};
    this.udp=dgram.createSocket("udp4");
    this.udp.on("message",(data,src)=>this.packet(data,src));
    this.tcp=config.tls?tls.createServer({...config.tls,minVersion:"TLSv1.2",ALPNProtocols:["http/1.1"],handshakeTimeout:4000},
      s=>this.stream(s)):net.createServer(s=>this.stream(s));
    this.tcp.maxConnections=256;
    this.tcp.on("connection",socket=>{
      this.connections.add(socket);
      socket.on("close",()=>this.connections.delete(socket));
    });
  }
  async listen() {
    const {host,port}=this.c;
    this.tcp.listen(port,host);
    await once(this.tcp,"listening");
    this.port=this.tcp.address().port;
    this.udp.bind(this.port,host);
    try {await once(this.udp,"listening");} catch(e) {this.tcp.close();throw e;}
    this.udp.on("error",()=>this.emit("lost"));
    this.tcp.on("error",()=>this.emit("lost"));
  }
  packet(data,src) {
    if(data.length===28 && data.subarray(0,4).equals(probeMagic)) {
      const token=this.probes.get(b64(data.subarray(4)));
      if(token?.kind==="udp") this.udp.send(token.value,src.port,src.address);
      return;
    }
    if(data.length>=20 && data.readUInt16BE(0)===257) {
      this.waiting.get(b64(data.subarray(8,20)))?.(data,src);
      return;
    }
    if(data.length>=4 && data[0]<80) this.feed(0,src.address,src.port,data);
  }
  binding(addr) {
    const {host,port}=endpoint(addr);
    const msg=new StunMessage(1), key=b64(msg.transactionId);
    return new Promise(resolve=>{
      const done=value=>{ clearTimeout(timer);this.waiting.delete(key);resolve(value); };
      const timer=setTimeout(()=>done(null),1800);
      this.waiting.set(key,(data,src)=>{
        if(src.port!==port || src.address!==host) return;
        const res=StunMessage.decode(data);
        const mapped=res && decodeMappedAddress(res,true);
        if(mapped && net.isIPv4(mapped.address) && mapped.port) done(mapped.address+":"+mapped.port);
      });
      this.udp.send(msg.encode(),port,host,err=>{if(err)done(null);});
    });
  }
  admit(ip) {
    const minute=Math.floor(Date.now()/60000);
    if(this.minute!==minute) {this.minute=minute;this.rates.clear();}
    const n=this.rates.get(ip)||0;
    if(n>=this.c.syncLimit || !n && this.rates.size>=1024) {
      this.rejected++;
      return false;
    }
    this.rates.set(ip,n+1);
    return true;
  }
  stream(socket) {
    if(socket.alpnProtocol==="http/1.1") {
      if(this.http) this.http.emit("connection",socket);
      else socket.destroy();
      return;
    }
    const ip=socket.remoteAddress,port=socket.remotePort,key=ip+":"+port;
    let stage=0,context;
    socket.on("close",()=>{
      if(this.streams.get(key)===socket) {
        this.streams.delete(key);
        this.feed(1,ip,port,Buffer.alloc(0));
      }
    });
    frames(socket,msg=>{
      check(stage<2);
      if(stage++===0) {
        if(msg.probe) {
          const token=this.probes.get(msg.probe);
          if(token?.kind==="tcp") send(socket,{token:b64(token.value)});
          socket.end();
          stage=2;
          return;
        }
        check(msg.hello===1 && this.admit(ip));
        context=random();
        send(socket,{challenge:context,limit:msg.incremental && this.c.incremental?this.c.maxPeers:undefined});
        return;
      }
      this.exchange(msg,context,ip).then(result=>{
        if(!socket.destroyed) {send(socket,result);socket.end();}
      }).catch(()=>socket.destroy());
    },data=>{
      check(this.child);
      this.streams.set(key,socket);
      this.feed(1,ip,port,data);
    },this.c.incremental?Math.max(peerLimit,this.c.maxPeers):peerLimit);
  }
  feed(kind,ip,port,data) {
    const input=this.child?.stdin;
    if(!input?.writable || data.length>=8192 || input.writableLength>1024*1024) return;
    const header=Buffer.alloc(9);
    header[0]=kind;
    header.set(ip.split(".").map(Number),1);
    header.writeUInt16BE(port,5);
    header.writeUInt16BE(data.length,7);
    input.write(Buffer.concat([header,data]));
  }
  pollUsage() {
    if(this.child?.stdin.writable && this.child.stdin.writableLength<65536)
      this.child.stdin.write(Buffer.from([2,0,0,0,0,0,0,0,0]));
  }
  stopRelay() {
    this.usage={used:0,bytes:0,denied:0};
    this.child?.kill();
    this.child=null;
    for (const socket of this.streams.values()) socket.destroy();
    this.streams.clear();
  }
  async relay(addr) {
    if(this.child && this.address===addr) return;
    this.stopRelay();
    const c=this.c;
    const child=spawn(c.binary,["pipe",addr],{env:{PATH:process.env.PATH,...c.relayEnv}});
    this.child=child;
    this.address=addr;
    child.stdin.on("error",()=>child.kill());
    child.on("exit",()=>{
      if(this.child===child) { this.stopRelay();this.emit("lost"); }
    });
    let pending=Buffer.alloc(0);
    child.stdout.on("data",data=>{
      if(child!==this.child) return;
      pending=Buffer.concat([pending,data]);
      while(pending.length>=9) {
        const length=pending.readUInt16BE(7);
        if(pending.length<9+length) return;
        const tcp=pending[0],ip=pending.subarray(1,5).join("."),port=pending.readUInt16BE(5);
        const payload=pending.subarray(9,9+length);
        pending=pending.subarray(9+length);
        if(tcp===2 && length===18) {
          this.usage={used:payload.readUInt16BE(0),bytes:Number(payload.readBigUInt64BE(2)),
            denied:Number(payload.readBigUInt64BE(10))};
        } else if(tcp) {
          const s=this.streams.get(ip+":"+port);
          if(!s || s.destroyed) continue;
          if(s.writableLength>1024*1024) s.destroy();
          else s.write(Buffer.concat([payload,Buffer.alloc((4-length%4)%4)]));
        } else this.udp.send(payload,port,ip);
      }
    });
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(Error("Relay timeout"));},4000);
      child.once("error",err=>{clearTimeout(timer);reject(err);});
      child.stderr.once("data",chunk=>{
        clearTimeout(timer);
        if(chunk.toString().startsWith("PIPE READY")) resolve();
        else {child.kill();reject(Error("Relay startup failed"));}
      });
    });
  }
  close() {
    this.stopRelay();
    this.tcp.close();
    for (const socket of this.connections) socket.destroy();
    this.udp.close();
  }
}
