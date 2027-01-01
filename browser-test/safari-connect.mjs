// Test-only browser entry for an authenticated Connect-DC invitation.
import {mountInvitation} from "../examples/rendezvous/invite-controls.mjs";
import {EchoClient} from "../js/examples/echo_grpc_dc.js";
import {EchoRequest} from "../js/examples/echo_pb.js";
import {connectFrameChannel,createConnectMuxChannel} from "../js/src/connectmux.js";
import {connectTraceHeaders} from "../js/src/tracing.js";
import {newTraceContext,setTracer,traceEnd} from "../js/src/codec.js";

export const muxOptions={};
setTracer({});
async function opened(dc) {
  const client=new EchoClient(createConnectMuxChannel(connectFrameChannel(dc),muxOptions));
  const req=(message,count=0)=>new EchoRequest({message,count});
  try {
    await client.unary(req("no credentials"));
    throw Error("No authentication challenge");
  } catch(error) {if(error.code!==16) throw error;}
  const root=newTraceContext("client","safari");
  const options=name=>({
    metadata:connectTraceHeaders("/echo.Echo/"+name,root,{authorization:"Bearer "+window.testToken}),
    onHeaders(headers) {
      if(headers["x-test-trace"]!==root.traceId) throw Error("Trace did not round trip");
    }
  });
  const parts=[req("one"),req("two")];
  const reply=await client.unary(req("hello"),options("Unary"));
  if(reply.message!=="echo: hello") throw Error("Unary");
  const ticks=[];
  for await(const item of await client.serverStream(req("hi",3),options("ServerStream"))) ticks.push(item.index);
  if(ticks.join()!=="0,1,2") throw Error("ServerStream");
  const joined=await client.clientStream(parts,options("ClientStream"));
  if(joined.message!=="one+two") throw Error("ClientStream");
  const messages=[];
  for await(const item of await client.bidi(parts,options("Bidi"))) messages.push(item.message);
  if(messages.join()!=="one,two") throw Error("Bidi");
  traceEnd("client","safari",root,"OK");
}
mountInvitation({opened,checkEcho:true});
