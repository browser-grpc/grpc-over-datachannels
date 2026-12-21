// Restrict both sides to public IPv4 STUN candidates. Never report raw SDP.
import {isIPv4} from "node:net";
import {usable} from "../examples/mesh/directory.mjs";
import {setTimeout as delay} from "node:timers/promises";

export class PathUnavailable extends Error {}

// Safari can report the previous mapping just after a network change.
// Keep the same page and contact, and never retry an RPC or driver error.
export async function waitForPath(connect,timeout=90000,pause=3000) {
  const deadline=Date.now()+timeout;
  for(;;) {
    try {return await connect();}
    catch(error) {
      if(!(error instanceof PathUnavailable) || Date.now()+pause>=deadline) throw error;
      await delay(pause);
    }
  }
}

export function publicOnly(sdp,label,other=new Set()) {
  const ips=new Set();
  const filtered=sdp.split(/\r?\n/).filter(line=>{
    if(!line.startsWith("a=candidate:")) return true;
    const [,,protocol,,ip,port,,type]=line.split(" ");
    if(type!=="srflx" || protocol.toLowerCase()!=="udp" || !isIPv4(ip) || !usable(ip+":"+port,false))
      return false;
    if(other.has(ip)) throw new PathUnavailable("Both browsers share a public IPv4 address. Check the second network.");
    ips.add(ip);
    return true;
  }).join("\r\n");
  if(!ips.size) throw new PathUnavailable(label+" has no public IPv4 STUN candidate");
  return {sdp:filtered,ips};
}

export function verifyRoute(route,ips) {
  if(!ips.has(route.address) || route.protocol!=="udp" || !["srflx","prflx"].includes(route.type))
    throw Error("Selected ICE path did not match the other network's public UDP candidates");
  return route.type;
}
