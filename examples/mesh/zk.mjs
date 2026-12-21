// Optional Semaphore membership. A proof binds a node public key to the
// configured roster without sending the user's private identity or roster.
import {Identity} from "@semaphore-protocol/identity";
import {Group} from "@semaphore-protocol/group";
import {generateProof,verifyProof} from "@semaphore-protocol/proof";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {join} from "node:path";
import {hash,check} from "./directory.mjs";

export function enroll(file) {
  const id=new Identity();
  writeFileSync(file,id.export(),{mode:0o600,flag:"wx"});
  return String(id.commitment);
}
const number=text=>BigInt("0x"+hash(text).toString("hex")).toString();
export async function membership(mesh,id,{identity,roster,artifacts}) {
  const user=Identity.import(readFileSync(identity,"utf8").trim());
  const members=JSON.parse(readFileSync(roster,"utf8"));
  check(Array.isArray(members) && members.length>=2 && members.length<=1024 &&
    new Set(members).size===members.length && members.includes(String(user.commitment)) &&
    members.every(s=>typeof s==="string" && /^[1-9]\d{0,76}$/.test(s)),"Invalid membership roster");
  const group=new Group(members.map(BigInt)), root=String(group.root);
  const scope=number("grpc-dc/mesh/zk/v1/"+mesh);
  const message=key=>number("grpc-dc/mesh/node/v1/"+key);
  const files=await circuits(artifacts);
  const proof=Buffer.from(JSON.stringify(await generateProof(user,group,message(id),scope,10,files)));
  const cache=new Map();
  return {proof,async accept(key,bytes) {
    if(cache.get(key)?.equals(bytes)) return true;
    const p=JSON.parse(bytes.toString("utf8"));
    if(p.merkleTreeDepth!==10 || p.scope!==scope || p.merkleTreeRoot!==root ||
      p.message!==message(key) || !Array.isArray(p.points) || p.points.length!==8 ||
      ![...p.points,p.nullifier].every(n=>typeof n==="string" && /^(0|[1-9]\d{0,76})$/.test(n))) return false;
    if(!await verifyProof(p)) return false;
    if(cache.size<128) cache.set(key,bytes);
    return true;
  }};
}

async function circuits(artifacts,install=false) {
  const files={};
  for (const [ext,digest] of Object.entries({
    wasm:"1e9e1e3ad9917164bc96c751e32fae724400b92063f5a2cfd22ca64674bf4f96",
    zkey:"f644af6753be9d48454d8f9bb74bf2e9a416dd7d1a704c3cf1d50e535969a19a"
  })) {
    files[ext]=join(artifacts,"semaphore-10."+ext);
    if(install) {
      const url="https://snark-artifacts.pse.dev/semaphore/4.13.0/semaphore-10."+ext;
      const response=await fetch(url,{signal:AbortSignal.timeout(60000)});
      check(response.ok,"Artifact download failed");
      const bytes=Buffer.from(await response.arrayBuffer());
      check(hash(bytes).toString("hex")===digest,"Invalid Semaphore artifacts");
      writeFileSync(files[ext],bytes);
    } else check(hash(readFileSync(files[ext])).toString("hex")===digest,"Invalid Semaphore artifacts");
  }
  return files;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const path=process.argv[2];
  check(path,"Choose a directory for verified proof artifacts");
  mkdirSync(path,{recursive:true});
  await circuits(path,true);
}
