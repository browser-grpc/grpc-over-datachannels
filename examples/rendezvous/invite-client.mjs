import {mountInvitation} from "./invite-controls.mjs";
import {Channel} from "../../js/src/channel.js";
import {EchoClient} from "../../js/examples/echo_grpc_dc.js";
import {EchoRequest} from "../../js/examples/echo_pb.js";

const req=(message,count=0)=>new EchoRequest({message,count});
async function* parts(){yield req("one");yield req("two");}
async function test(channel) {
  const client=new EchoClient(channel);
  const word=crypto.getRandomValues(new Uint32Array(2)).join("-");
  const reply=(await client.unary(req(word))).message;
  if(reply!==word && reply!=="echo: "+word) throw Error("Unary failed");
  const ticks=[];
  for await(const item of await client.serverStream(req("tick",3))) ticks.push(item.index);
  if(ticks.join()!=="0,1,2") throw Error("Server streaming failed");
  const joined=await client.clientStream(parts());
  if(joined.index!==2 && joined.message!=="one+two") throw Error("Client streaming failed");
  const replies=[];
  for await(const item of await client.bidi(parts())) replies.push(item.message);
  if(replies.join()!=="one,two") throw Error("Bidirectional streaming failed");
}

mountInvitation({opened:dc=>test(new Channel(dc)),checkEcho:true,handoff:true});
