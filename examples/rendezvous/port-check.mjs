// Gather independently so adding a second STUN server cannot change the tested route.
export async function mappings() {
  const pc=new RTCPeerConnection({iceServers:[
    {urls:"stun:stun.l.google.com:19302"},{urls:"stun:stun.cloudflare.com:3478"}]});
  const ports=new Set(),related=new Set(),addresses=new Set();
  let timer;
  try {
    const done=new Promise(resolve=>{
      pc.onicecandidate=({candidate:c})=>{
        if(!c) return resolve();
        if(c.type!=="srflx" || c.protocol!=="udp" || !c.address?.includes(".")) return;
        ports.add(c.port);
        addresses.add(c.address);
        if(c.relatedPort) related.add(c.relatedPort);
      };
      timer=setTimeout(resolve,4000);
    });
    pc.createDataChannel("mapping");
    await pc.setLocalDescription(await pc.createOffer());
    await done;
    return {addresses:addresses.size,ports:ports.size,relatedPorts:related.size};
  } finally {clearTimeout(timer);pc.close();}
}

export function portAdvice({addresses,ports}) {
  if(ports>1 || addresses>1)
    return "STUN found different UDP endpoints. A return code may point to the wrong port. Ask for a reachable server address or use a LAN invitation on the same Wi-Fi.";
  if(ports===1)
    return "One UDP endpoint observed. Only a successful connection confirms that the return code works.";
  return "No public IPv4 candidate observed. Check the network or use a LAN invitation on the same Wi-Fi.";
}
