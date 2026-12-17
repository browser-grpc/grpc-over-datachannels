// Test page only. The application never imports the software authenticator.
import {encodeCBOR} from "@levischuck/tiny-cbor";
import {createIdentity,unlock,forget} from "./wallet.mjs";
import {checkRoster,proveRequest} from "./anonymous.mjs";
import {Comment} from "./trust_pb.js";
import {post} from "./protocol.mjs";

const keys=new Map(),wallets=new Set();
const bytes=(...parts)=>new Uint8Array(parts.flatMap(p=>typeof p==="number"?[p]:[...p]));
const text=value=>new TextEncoder().encode(value);
const digest=async value=>new Uint8Array(await crypto.subtle.digest("SHA-256",value));
const b64=value=>btoa(String.fromCharCode(...value)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
function integer(value){
  let i=0;
  while(i<value.length-1 && value[i]===0) i++;
  const n=bytes(value[i]&128?[0]:[],value.slice(i));
  return bytes(2,n.length,n);
}

// Ephemeral test credentials with real ES256 signatures. UV and presence are
// simulated. Never override navigator.credentials or persist a signing key.
async function software(options,slot,create){
  if(location.hostname!=="localhost") throw Error("Expected loopback");
  const client=text(JSON.stringify({type:create?"webauthn.create":"webauthn.get",
    challenge:options.challenge,origin:location.origin,crossOrigin:false}));
  const rp=await digest(text("localhost"));
  const response={clientDataJSON:b64(client)};
  if(create){
    if(options.authenticatorSelection.residentKey!=="required") throw Error("Resident key required");
    const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
    const pub=new Uint8Array(await crypto.subtle.exportKey("raw",pair.publicKey));
    const cose=encodeCBOR(new Map([[1,2],[3,-7],[-1,1],[-2,pub.slice(1,33)],[-3,pub.slice(33)]]));
    const id=crypto.getRandomValues(new Uint8Array(32));
    keys.set(slot,{key:pair.privateKey,id:b64(id),handle:options.user.id});
    const data=bytes(rp,0x45,new Uint8Array(20),0,id.length,id,cose);
    response.attestationObject=b64(encodeCBOR(new Map([["fmt","none"],["attStmt",new Map()],["authData",data]])));
  } else {
    if(options.allowCredentials?.length) throw Error("Expected discoverable login");
    const {key,handle}=keys.get(slot);
    const data=bytes(rp,5,0,0,0,0);
    const sig=new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,bytes(data,await digest(client))));
    const der=bytes(integer(sig.slice(0,32)),integer(sig.slice(32)));
    Object.assign(response,{userHandle:handle,authenticatorData:b64(data),signature:b64(bytes(48,der.length,der))});
  }
  const {id}=keys.get(slot);
  return {type:"public-key",id,rawId:id,response,clientExtensionResults:create?{credProps:{rk:true}}:{}};
}

async function perform({op,options,slot,create,platform,snapshot,key}){
  if(op==="credential"){
    if(!platform) return software(options,slot,create);
    const method=create?"create":"get";
    const parse=create?"parseCreationOptionsFromJSON":"parseRequestOptionsFromJSON";
    const button=document.querySelector("button");
    button.textContent=(create?"Create":"Use")+" test passkey "+slot;
    button.hidden=false;
    try {
      const credential=await new Promise((resolve,reject)=>{
        button.onclick=()=>{
          try {resolve(navigator.credentials[method]({publicKey:PublicKeyCredential[parse](options)}));}
          catch(error){reject(error);}
        };
      });
      return credential.toJSON();
    } finally {button.hidden=true;}
  }
  if(op==="wallet"){
    const id=await createIdentity();
    wallets.add(id);
    return id;
  }
  if(op==="proof"){
    if(!wallets.has(key)) throw Error("Unknown wallet");
    const {group}=await checkRoster(location.origin,post,snapshot,2,sessionStorage);
    return proveRequest(await unlock(key),location.origin,post,snapshot,group,0,Comment,new Comment({text:"Pair"}));
  }
  if(op==="finish"){
    for(const id of wallets) await forget(id);
    wallets.clear();
    keys.clear();
    return true;
  }
  throw Error("Unknown test operation");
}
const output=document.querySelector("pre");
try {
  let result=true;
  for(;;){
    const res=await fetch(location.pathname,{method:"POST",body:JSON.stringify({result})});
    if(!res.ok) throw Error("Test connection failed");
    const job=await res.json();
    if(job.op==="stop") break;
    output.textContent="Testing "+job.op+"…";
    result=await perform(job);
  }
  output.textContent="Tests complete";
} catch(error){
  output.textContent="Test failed";
  await fetch(location.pathname,{method:"POST",body:JSON.stringify({error:error.name})}).catch(()=>{});
} finally {for(const id of wallets) await forget(id);}
