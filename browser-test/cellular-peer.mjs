// Runs unchanged in both browsers. Signaling uses the test driver only.
import {Channel} from "../js/src/channel.js";
import {Server} from "../js/src/server.js";
import {EchoClient,createEchoService} from "../js/examples/echo_grpc_dc.js";
import {EchoRequest,EchoResponse} from "../js/examples/echo_pb.js";

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const request=(message,count=0)=>new EchoRequest({message,count});
async function* parts() {yield request("one");yield request("two");}
let received;
const server=new Server();
server.addService(createEchoService({
  async unary(req) {
    received=req.message;
    return new EchoResponse({message:"echo "+req.message});
  },
  async *serverStream(req) {
    for(let index=0;index<req.count;index++) yield new EchoResponse({index});
  },
  async clientStream(input) {
    const messages=[];
    for await(const req of input) messages.push(req.message);
    return new EchoResponse({message:messages.join("+")});
  },
  async *bidi(input) {
    for await(const req of input) yield new EchoResponse({message:req.message});
  },
}));

let pc,dc,started,setupMs,active;
async function describe(iceServers,offer,policy="all") {
  pc?.close();
  started=performance.now();
  pc=new RTCPeerConnection({iceServers,iceTransportPolicy:policy});
  pc.ondatachannel=event=>server.serve(event.channel);
  dc=pc.createDataChannel("grpc-dc-test");
  dc.onopen=()=>{setupMs=performance.now()-started;};
  if(offer) await pc.setRemoteDescription({type:"offer",sdp:offer});
  await pc.setLocalDescription(offer?await pc.createAnswer():await pc.createOffer());
  for(let n=0;pc.iceGatheringState!=="complete" && n<100;n++) await sleep(100);
  return pc.localDescription.sdp;
}

async function check(contact) {
  if(!contact) throw Error("No signed contact received");
  for(let n=0;dc.readyState!=="open" && n<250;n++) {
    if(pc.iceConnectionState==="failed") break;
    await sleep(100);
  }
  if(dc.readyState!=="open") throw Error("DataChannel unavailable, ICE "+pc.iceConnectionState);
  const client=new EchoClient(new Channel(dc));
  active=client;
  const reply=await client.unary(request(contact));
  if(reply.message!=="echo "+contact) throw Error("unary failed");
  const ticks=[];
  for await(const res of await client.serverStream(request("tick",3))) ticks.push(res.index);
  if(ticks.join(",")!=="0,1,2") throw Error("server streaming failed");
  if((await client.clientStream(parts())).message!=="one+two") throw Error("client streaming failed");
  const echoes=[];
  for await(const res of await client.bidi(parts())) echoes.push(res.message);
  if(echoes.join(",")!=="one,two") throw Error("bidirectional streaming failed");
  return true;
}

globalThis.cellTest={
  describe,
  accept:answer=>pc.setRemoteDescription({type:"answer",sdp:answer}),
  async route() {
    // ICE stats can lag a newly opened DataChannel by a sampling interval.
    for(let attempt=0;attempt<25;attempt++) {
      const stats=await pc.getStats();
      const transport=[...stats.values()].find(s=>s.type==="transport" && s.selectedCandidatePairId);
      const pair=stats.get(transport?.selectedCandidatePairId) ??
        [...stats.values()].find(s=>s.type==="candidate-pair" && s.nominated && s.state==="succeeded");
      const remote=stats.get(pair?.remoteCandidateId);
      const local=stats.get(pair?.localCandidateId);
      if(pair?.state==="succeeded" && pair.bytesSent && pair.bytesReceived && remote && local)
        return {address:remote.address,type:remote.candidateType,protocol:remote.protocol,
          localType:local.candidateType,relayProtocol:local.relayProtocol};
      await sleep(100);
    }
    throw Error("No active bidirectional ICE path");
  },
  async measure() {
    const timings=[];
    async function echo(message) {
      const response=await active.unary(request(message),{timeout:5000});
      if(response.message!=="echo "+message) throw Error("Incorrect benchmark reply");
    }
    for(let i=0;i<9;i++) {
      const start=performance.now();
      await echo("ping");
      timings.push(performance.now()-start);
    }
    timings.sort((a,b)=>a-b);
    const data="x".repeat(8192);
    const start=performance.now();
    for(let i=0;i<8;i++) await echo(data);
    const elapsed=Math.max(0.01,performance.now()-start);
    return {setupMs,medianMs:timings[4],maxMs:timings[8],payloadMbps:data.length*8*8/elapsed/1000};
  },
  async check(contact) {
    let timer;
    try {
      return await Promise.race([check(contact??received),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error("RPC timeout")),35000);
      })]);
    } finally {clearTimeout(timer);}
  },
  received:()=>received,
};
