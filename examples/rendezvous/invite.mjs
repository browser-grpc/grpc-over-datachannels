// ASCII representation of the generated browser rendezvous descriptor.
// No URL fetch, alternative candidate or relay configuration is accepted.
export const prefix="grpc-dc://dial/1/";
const dual="grpc-dc://dial/3/";
const v6="grpc-dc://dial/2/";
export const now=()=>Math.floor(Date.now()/1000);

export function decodeInvite(text,time=now()) {
  const value=text.trim();
  if(value.startsWith(dual)) {
    const [first,second,...fields]=value.slice(dual.length).split("/");
    if(value.length>180 || fields.length!==4) throw Error("Malformed dual-stack invitation");
    const preferred=decodeInvite(v6+first+"/"+fields.join("/"),time);
    fields[3]=preferred.descriptor.fingerprint.replaceAll(":","");
    const result=decodeInvite(prefix+second+"/"+fields.join("/"),time);
    return {...result,ipv6:preferred.descriptor};
  }
  const ipv6=value.startsWith(v6);
  if(value.length>160 || !ipv6 && !value.startsWith(prefix)) throw Error("Expected a grpc-dc direct invite");
  const m=/^([\da-fA-F.:\[\]]+):([1-9]\d{0,4})\/(\d{10})\/([a-z0-9]{8})\/([a-zA-Z0-9]{24})\/([a-zA-Z0-9_-]+)$/.exec(value.slice(prefix.length));
  if(!m) throw Error("Malformed direct invite");
  const [,address,port,expires,iceUfrag,icePwd,key]=m;
  let host=address,digest=key;
  if(ipv6) {
    if(!/^\[[0-9a-f:]+\]$/i.test(address) || !/^[a-zA-Z0-9_-]{43}$/.test(key))
      throw Error("Malformed IPv6 invite");
    host=new URL("http://"+address).hostname.slice(1,-1);
    if(!/^[23][\da-f]{3}:/.test(host) && host!=="::1") throw Error("Invalid IPv6 endpoint");
    digest=Array.from(atob(key.replaceAll("-","+").replaceAll("_","/")+"="),
      c=>c.charCodeAt(0).toString(16).padStart(2,"0")).join("");
  } else {
    const octets=host.split(".");
    if(octets.length!==4 || octets.some(x=>!/^\d{1,3}$/.test(x) || Number(x)>255 || String(Number(x))!==x) ||
       Number(octets[0])===0 || Number(octets[0])>=224 || !/^[0-9a-f]{64}$/i.test(key))
      throw Error("Invalid IPv4 endpoint or fingerprint");
  }
  if(Number(port)>65535) throw Error("Invalid port");
  if(Number(expires)<=time) throw Error("Invite expired. Ask for a fresh message.");
  if(Number(expires)>time+660) throw Error("Check the invite and your device clock");
  return {expires:Number(expires),descriptor:{host,port:Number(port),iceUfrag,icePwd,
    fingerprint:digest.toUpperCase().match(/../g).join(":"),setup:"passive"}};
}

export function encodeInvite(descriptor,expires) {
  const {host,port,iceUfrag,icePwd,fingerprint}=descriptor;
  const ipv6=host.includes(":");
  const hex=fingerprint.replaceAll(":","");
  const key=ipv6?btoa(String.fromCharCode(...hex.match(/../g).map(b=>parseInt(b,16))))
    .replaceAll("+","-").replaceAll("/","_").replaceAll("=",""):hex;
  const text=(ipv6?v6+"["+host+"]":prefix+host)+":"+port+"/"+expires+"/"+iceUfrag+"/"+icePwd+"/"+key;
  decodeInvite(text);
  return text;
}

// Both addresses share one identity, one expiry and one set of ICE credentials.
export function encodeDual(ip6,ip4,expires) {
  if(!ip6.host.includes(":") || ip4.host.includes(":") ||
    ["iceUfrag","icePwd","fingerprint","setup"].some(k=>ip4[k]!==ip6[k])) throw Error("Mismatched dual listener");
  const [first,...fields]=encodeInvite(ip6,expires).slice(v6.length).split("/");
  const second=encodeInvite(ip4,expires).slice(prefix.length).split("/")[0];
  const code=dual+[first,second,...fields].join("/");
  decodeInvite(code);
  return code;
}
