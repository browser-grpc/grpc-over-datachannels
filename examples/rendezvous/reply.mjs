// The response can only request a few small ICE priming packets for
// one public UDP endpoint. It cannot select a protocol, content or relay.
export const replyPrefix="grpc-dc://reply/1/";
async function signHmac(secret,message) {
  const key=await crypto.subtle.importKey("raw",secret,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",key,message));
}
export async function answerCode({descriptor,expires},address,port,sign=signHmac) {
  const payload=replyPrefix+address+":"+port+"/"+descriptor.iceUfrag+"/"+expires;
  const bytes=new TextEncoder();
  const signature=await sign(bytes.encode(descriptor.icePwd),bytes.encode(payload));
  const tag=btoa(String.fromCharCode(...signature)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
  return payload+"/"+tag;
}
