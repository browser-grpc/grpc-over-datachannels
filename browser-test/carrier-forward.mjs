// Loop only inside the isolated topology. The NAT side opens one outbound
// connection. Each TURN client needs a distinct source port at coturn.
import {createSocket} from "node:dgram";
import {connect,createServer} from "node:net";
import {writeFileSync} from "node:fs";
import {once} from "node:events";
import {WebSocket,WebSocketServer} from "ws";
import assert from "node:assert/strict";

const [role,dir]=process.argv.slice(2);
const edge="11.20.0.1",behind="192.168.42.2",reader="11.20.1.2";
const signal=label=>writeFileSync(dir+"/"+label,"ok");
const streams=new Map();
function send(ws,id,bytes) {
  const header=Buffer.alloc(4);
  header.writeUInt32BE(id);
  ws.send(Buffer.concat([header,bytes]));
}
if(role==="edge") {
  const listener=new WebSocketServer({host:edge,port:8800});
  await once(listener,"listening");
  signal("edge");
  const [ws,req]=await once(listener,"connection");
  assert.equal(req.socket.remoteAddress,"11.20.0.2"); // both NATs traversed
  const udp=createSocket("udp4");
  const ports=new Set();
  udp.on("message",(bytes,from)=>{
    assert.equal(from.address,reader);
    ports.add(from.port);
    if(ports.size===2) signal("udp");
    send(ws,from.port,bytes);
  });
  udp.bind(3480,edge);
  let next=65536;
  const tcp=createServer(socket=>{
    assert.equal(socket.remoteAddress,reader);
    socket.setNoDelay(true);
    const id=next++;
    streams.set(id,socket);
    if(next===65538) signal("tcp");
    socket.on("data",bytes=>send(ws,id,bytes));
    socket.on("error",()=>socket.destroy());
    socket.on("close",()=>{streams.delete(id);send(ws,id,Buffer.alloc(0));});
  });
  tcp.listen(3480,edge);
  await once(tcp,"listening");
  ws.on("message",frame=>{
    const id=frame.readUInt32BE(),bytes=frame.subarray(4);
    if(id<65536) udp.send(bytes,id,reader);
    else if(!bytes.length) streams.get(id)?.end();
    else streams.get(id)?.write(bytes);
  });
  signal("forwarding");
} else {
  assert.equal(role,"home");
  const ws=new WebSocket("ws://"+edge+":8800");
  ws.on("message",frame=>{
    const id=frame.readUInt32BE(),bytes=frame.subarray(4);
    if(!bytes.length) return streams.get(id)?.end();
    if(!streams.has(id)) {
      if(id<65536) {
        const s=createSocket("udp4");
        s.on("message",reply=>send(ws,id,reply));
        streams.set(id,s);
      } else {
        const s=connect(3478,behind).setNoDelay(true);
        s.on("data",reply=>send(ws,id,reply));
        s.on("error",()=>s.destroy());
        s.on("close",()=>{streams.delete(id);send(ws,id,Buffer.alloc(0));});
        streams.set(id,s);
      }
    }
    if(id<65536) streams.get(id).send(bytes,3478,behind);
    else streams.get(id).write(bytes);
  });
}
