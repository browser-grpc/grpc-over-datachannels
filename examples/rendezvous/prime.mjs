import {timingSafeEqual} from "node:crypto";
export {readQr} from "../mesh/invite-media.mjs";
import {setTimeout as sleep} from "node:timers/promises";
import {StunMessage} from "../../webrtc/js/stun.js";
import {endpoint,usable} from "../mesh/directory.mjs";
import {now} from "./invite.mjs";
import {replyPrefix,answerCode} from "./reply.mjs";

export function replyHandler(socket,invite,wait=sleep) {
  const used=new Set();
  return async text=>{
    text=text.trim();
    if(!text.startsWith(replyPrefix) || text.length>160 || invite.descriptor.host.includes(":"))
      throw Error("Invalid IPv4 reply");
    const target=text.slice(replyPrefix.length).split("/")[0];
    const {host,port}=endpoint(target);
    if(port<1024 || !usable(target,false) || host===invite.descriptor.host) throw Error("Unusable reply endpoint");
    const expected=Buffer.from(await answerCode(invite,host,port));
    const received=Buffer.from(text);
    if(expected.length!==received.length || !timingSafeEqual(expected,received))
      throw Error("Reply for a different invitation");
    if(used.has(target) || used.size>=5 || invite.expires<=now()) throw Error("Reply used or expired");
    used.add(target);
    // Leave the dialer a short head start. Some hotspots discard the
    // return path when the first incoming packet beats the outgoing check.
    // Back off while waiting for a valid ICE check from that exact socket.
    const stop=new AbortController();
    const cancel=()=>stop.abort();
    function receive(buf,from) {
      if(from.port!==port || from.address!==host || buf.length<20 || buf.readUInt16BE(0)!==1) return;
      const msg=StunMessage.decode(buf);
      if(msg?.checkIntegrity(buf,invite.descriptor.icePwd)) cancel();
    }
    socket.on("message",receive);
    socket.once("close",cancel);
    try {
      for(const delay of [25,80,160,320,640,1280]) {
        await wait(delay,undefined,{signal:stop.signal});
        if(stop.signal.aborted || now()>=invite.expires) break;
        const packet=new StunMessage(0x0011).encode();
        await new Promise((ok,fail)=>socket.send(packet,port,host,err=>err?fail(err):ok()));
      }
    } catch(error) {
      if(!stop.signal.aborted || error.name!=="AbortError") throw error;
    } finally {
      socket.off("message",receive);
      socket.off("close",cancel);
    }
  };
}
