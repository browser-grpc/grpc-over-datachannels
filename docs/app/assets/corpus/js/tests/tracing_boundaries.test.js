import assert from "node:assert/strict";
import test from "node:test";
import { Channel, Server, memoryDataChannelPair, newTraceContext, setTracer, traceEnd } from "../index.js";
import { KafkaClient, createKafkaService } from "../src/kafka_grpc_dc.js";
import { ProduceRequest, ProduceResponse, Record } from "../src/kafka_pb.js";
import { createConnectMuxTransport, serveGeneratedService } from "../src/connectmux.js";
import { createEchoService } from "../examples/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { connectTraceHeaders, consumeWithTrace, handleConnectTrace, peerTrace, produceWithTrace } from "../src/tracing.js";

function connectEcho() {
  const [a,b] = [{},{}];
  const endpoint = (self,other) => ({
    send(data) { queueMicrotask(() => other.receive(data)); },
    onMessage(fn) { self.receive = fn; }, onClose() {},
  });
  const method = { name:"Unary", parent:{typeName:"echo.Echo"}, input:EchoRequest, output:EchoResponse };
  const path = "/echo.Echo/Unary";
  const service = createEchoService({
    unary: (r,ctx) => handleConnectTrace(path,ctx.metadata,() => new EchoResponse({message:r.message})),
  });
  serveGeneratedService(endpoint(a,b),service);
  const transport = createConnectMuxTransport(endpoint(b,a),{
    serialize: (Type,msg) => Type.encode(msg), deserialize: (Type,data) => Type.decode(data),
  });
  return parent => transport.unary(method,null,3000,connectTraceHeaders(path,parent),new EchoRequest({message:"ok"}));
}

async function exercise(t, relay) {
  const starts=[],ends=[];
  setTracer({
    onStart:(kind,path,id,span,parent)=>starts.push({kind,path,id,span,parent}),
    onEnd:(kind,path,id,span,status)=>ends.push({span,status}),
  });
  t.after(()=>setTracer(null));
  const root=newTraceContext("internal","/example.Workflow/Run");
  const echo=connectEcho();
  const server=new Server();
  const kafka=createKafkaService({
    async produce(req) {
      // Generated Kafka protobufs have crossed the gRPC wire. Handle the
      // received record separately from the producing RPC's ambient context.
      const reply=await consumeWithTrace(req.records[0],echo);
      assert.equal(reply.message.message,"ok");
      return new ProduceResponse();
    },
  });
  server.addService({name:kafka.name,methods:{Produce:kafka.methods.Produce}});
  let client;
  if (relay) {
    const {Peer}=await import("../../webrtc/js/peer.js");
    const {fakeTurnServer,USER,PASS}=await import("../../webrtc/js/test/fake_turn.js");
    const turn=await fakeTurnServer();
    t.after(()=>turn.close());
    const opts={localIps:["10.11.12.13"],turnServers:[{address:turn.server,username:USER,password:PASS}]};
    const left=await Peer.create({...opts,traceStep:peerTrace(root)});
    t.after(()=>left.close());
    const right=await Peer.create(opts);
    t.after(()=>right.close());
    left.handleAnswer(right.handleOffer(left.createOffer()));
    const [a,b]=await Promise.all([left.connect(),right.connect()]);
    b.onchannel=dc=>server.serve(dc);
    client=new KafkaClient(new Channel(a.openChannel({label:"grpc"})));
    t.after(()=>assert.ok(turn.stats.chanData>0));
  } else {
    const [a,b]=memoryDataChannelPair();
    server.serve(b);
    client=new KafkaClient(new Channel(a));
  }
  const request=new ProduceRequest({topic:"private-topic",records:[new Record({headers:[
    {key:"traceparent",value:new Uint8Array([1])},
  ]})]});
  await produceWithTrace(client,request,root,{timeout:5000});
  assert.equal(request.records[0].headers[0].value.length,1);
  traceEnd("internal","/example.Workflow/Run",root,"OK");
  assert.ok(starts.every(s=>s.id===root.traceId));
  assert.equal(starts.length,relay?10:6);
  const find=kind=>starts.find(s=>s.kind===kind);
  const producer=find("producer"),consumer=find("consumer");
  assert.equal(producer.parent,root.spanId);
  assert.equal(consumer.parent,producer.span);
  assert.equal(find("client").parent,producer.span);
  assert.equal(starts.find(s=>s.path==="/echo.Echo/Unary").parent,consumer.span);
  assert.deepEqual(ends.map(e=>e.span).sort(),starts.map(s=>s.span).sort());
  assert.ok(ends.every(e=>e.status==="OK"));
  assert.doesNotMatch(JSON.stringify(starts),/private-topic|10\.11\.12\.13|127\.0\.0\.1/);
}

test("gRPC, Kafka record and Connect mux share an explicit workflow",t=>exercise(t,false));
test("TURN and WebRTC negotiation join the same workflow",{
  skip:process.env.GRPC_DC_TRACE_RELAY!=="1",timeout:30000,
},t=>exercise(t,true));

test("private methods suppress Connect context and unsampled records stay silent",async t=>{
  let starts=0;
  setTracer({onStart(){starts++;}});
  t.after(()=>setTracer(null));
  const ctx={traceId:"a".repeat(32),spanId:"b".repeat(16),sampled:false};
  assert.equal(connectTraceHeaders("/community.Board/Recent",ctx).has("traceparent"),false);
  assert.throws(()=>connectTraceHeaders("/community.Board/Recent",ctx,{baggage:"x"}));
  const original = new ProduceRequest({ records: [new Record()] });
  await produceWithTrace({produce(request) {
    const decoded = ProduceRequest.decode(request.constructor.encode(request));
    return consumeWithTrace(decoded.records[0], child => {
      assert.equal(child.sampled,false);
      assert.equal(child.traceId,ctx.traceId);
    });
  }}, original, ctx);
  assert.deepEqual(original.records[0].headers, []);
  assert.equal(starts,0);
});
