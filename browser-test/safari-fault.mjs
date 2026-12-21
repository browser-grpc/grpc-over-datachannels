// The SSH control channel models delivery of an out-of-band reply. This
// deliberately uses the observed LAN endpoint, never a public STUN service.
import "../examples/rendezvous/invite-client.mjs";
import {answerCode} from "../examples/rendezvous/reply.mjs";
import {decodeInvite} from "../examples/rendezvous/invite.mjs";

async function control(command,body="") {
  const response=await fetch(location.pathname+"/"+command,{method:"POST",body});
  if(!response.ok) throw Error("Fault control failed");
  return response;
}
window.punch=async text=>{
  const [host,port]=await (await control("mapping")).json();
  const code=await answerCode(decodeInvite(text),host,port);
  await new Promise(resolve=>setTimeout(resolve,1600));
  await control("punch",code);
};
window.resetMapping=()=>control("reset");
