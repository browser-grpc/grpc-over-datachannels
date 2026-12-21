// Disposable two-browser verifier. Never mount these routes on Vault.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {createServer} from "node:http";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {passkeyIssuer} from "../passwordless/passkeys.mjs";
import {discover,open} from "./mobile.mjs";
import {ledger,actionDigest} from "./ledger.mjs";
import {demoLimits} from "./policy.mjs";
import {membershipGuard} from "./server.mjs";
import {post} from "./protocol.mjs";
import {Comment} from "./trust_pb.js";

const platform=process.env.MOBILE_CREDENTIALS==="platform";
if(platform && process.env.MOBILE_TARGETS==="ios,android" && process.env.MOBILE_AVD) throw Error("For a platform run, start a visible emulator and unset MOBILE_AVD");
const phones=discover("ios");
const targets=process.env.MOBILE_TARGETS==="ios,android"
  ? [phones.at(-1),discover("android")[0]]
  : phones.slice(-2);
if(targets.length!==2) throw Error("Select two iPhone simulator runtimes for the paired test");
const clients=targets.map(()=>({path:"/"+randomBytes(24).toString("hex")+"/",next:Promise.withResolvers()}));
const bundle=await build({entryPoints:[fileURLToPath(new URL("./pair-probe.mjs",import.meta.url))],
  format:"esm",bundle:true,write:false,minify:true,target:"es2022"});
const failure=Promise.withResolvers();
let origin,issuer,store,ending=false;
const server=createServer(async(req,res)=>{
  res.setHeader("cache-control","no-store");
  res.setHeader("content-security-policy","default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; frame-ancestors 'none'");
  if("http://"+req.headers.host!==origin) return res.writeHead(403).end();
  const client=clients.find(c=>req.url===c.path);
  try {
    if(req.method==="GET"){
      if(client) client.host?.emit("loaded");
      if(client) return res.writeHead(200,{"content-type":"text/html; charset=utf-8"}).end(
        '<meta name="viewport" content="width=device-width"><h1>Two-device test</h1><pre>Connecting…</pre><button hidden></button><script type="module" src="pair.js"></script>');
      if(clients.some(c=>req.url===c.path+"pair.js")) return res.writeHead(200,{"content-type":"text/javascript"}).end(bundle.outputFiles[0].contents);
      if(/^\/trust\/semaphore-10\.(wasm|zkey)$/.test(req.url)){
        const file=new URL("./dist/"+req.url.split("/").pop(),import.meta.url);
        return res.writeHead(200,{"content-type":req.url.endsWith("wasm")?"application/wasm":"application/octet-stream"}).end(await readFile(file));
      }
    }
    if(!client || req.method!=="POST" || req.headers.origin!==origin) return res.writeHead(404).end();
    let body="";
    for await(const chunk of req){body+=chunk;if(body.length>65536) throw Error("Oversized result");}
    const {result,error}=JSON.parse(body);
    if(error) throw Error("Device failed at "+client.last+" ("+error+")");
    if(client.reply) throw Error("Unexpected duplicate device response");
    client.reply=job=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(job));
    client.next.resolve(result);
  } catch(error){res.destroy();failure.reject(error);}
});

async function step(client,job){
  await client.next.promise;
  client.last=job.op;
  const reply=client.reply;
  client.reply=null;
  client.next=Promise.withResolvers();
  reply(job);
  return client.next.promise;
}

async function scenario(){
  let stage="opening browsers";
  const status=value=>{stage=value;console.error("Pair • "+stage);};
  const [left,right]=clients;
  issuer=await passkeyIssuer({origin,audience:"example.Vault",allowRegistration:()=>true,manageKeys:true,
    trust:{attach(db){store=ledger(db,origin,demoLimits);}}});
  const guard=membershipGuard(store).guard(post,Comment,{age:0,peers:1,quota:1},()=>true);
  for(const [i,c] of clients.entries()){
    c.host=open(targets[i],origin+c.path,i===0);
    c.closed=once(c.host,"close").then(([code])=>{
      if(!ending) failure.reject(Error(targets[i].label+" exited during "+stage));
      return code;
    },e=>{failure.reject(e);return 1;});
    c.host.stdout.resume();
    // The first device owns the SSH tunnel shared by both browsers.
    await c.next.promise;
  }
  async function ceremony(user,kind,action={},offered,token=user.token){
    const {publicKey,ceremony}=offered ?? await issuer.options(kind,undefined,null,token,action);
    const create=kind==="register" || kind==="add";
    if(kind==="login") assert.equal(publicKey.allowCredentials,undefined);
    const response=await step(user.device,{op:"credential",slot:user.slot,options:publicKey,platform,create});
    return issuer.finish(kind,ceremony,response,null,token);
  }
  async function login(device,slot,account){
    const user={device,slot};
    if(!account) account=await ceremony(user,"register");
    const first=await ceremony(user,"login");
    const refreshed=await issuer.refresh(first.token);
    await assert.rejects(issuer.verify(first.token));
    user.token=refreshed.token;
    user.claims=await issuer.verify(user.token);
    assert.equal(user.claims.sub,account.sub);
    user.key=await step(device,{op:"wallet"});
    return user;
  }
  async function change(user,operation,argument=""){
    const action={operation,argument},target=actionDigest(action);
    const result=await ceremony(user,"trust",{target});
    assert.equal(result.sub,user.claims.sub);
    assert.equal(result.target,target);
    return store.change(result.sub,action,user.claims.sid);
  }
  status("discoverable registration, sign-in and renewal");
  const a=await login(left,"A"),b=await login(right,"B");
  assert.notEqual(a.claims.sub,b.claims.sub);
  status("peer confirmation");
  for(const u of [a,b]) await change(u,"join",u.key);
  const {invite}=await change(a,"offer");
  const {phrase}=await change(b,"meet",invite);
  assert.equal(store.profile(a.claims.sub).pending.phrase,phrase);
  await change(a,"seal",phrase);
  for(const u of [a,b]){
    assert.ok(store.profile(u.claims.sub).eligible);
    status("anonymous proof and replay denial on "+u.slot);
    const metadata=await step(u.device,{op:"proof",key:u.key,snapshot:store.snapshot(post)});
    const submit=()=>guard(new Comment({text:"Pair"}),{metadata});
    assert.equal(await submit(),true);
    await assert.rejects(submit(),e=>e.code===7);
  }
  status("second passkey and membership transfer");
  const options=await ceremony(a,"confirm",{op:"add"});
  await ceremony({device:right,slot:"A2"},"add",{},options,a.token);
  const next=await login(right,"A2",a.claims);
  assert.notEqual(next.claims.sid,a.claims.sid);
  const {code}=await change(next,"prepare",next.key);
  await assert.rejects(change(next,"transfer",code),/Trust check failed/);
  await change(a,"transfer",code);
  const profile=store.profile(a.claims.sub);
  assert.equal(profile.commitment,next.key);
  assert.ok(profile.activating && !profile.eligible && profile.links.length===1);
  status("revocation");
  for(const u of [a,b,next]){
    await issuer.logout(u.token);
    await assert.rejects(issuer.verify(u.token));
    await assert.rejects(issuer.refresh(u.token));
  }
  for(const c of clients){assert.equal(await step(c,{op:"finish"}),true);c.reply({op:"stop"});}
}

const timeout=setTimeout(()=>failure.reject(Error("Two-device test timed out")),platform?900000:300000);
for(const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>failure.reject(Error("Interrupted")));
try {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  origin="http://localhost:"+server.address().port;
  await Promise.race([scenario(),failure.promise]);
} finally {
  ending=true;
  clearTimeout(timeout);
  server.close();
  server.closeAllConnections();
  issuer?.close();
  await globalThis.curve_bn128?.terminate();
  for(const c of clients.reverse()){
    if(!c.host) continue;
    c.host.stdin.end();
    const kill=setTimeout(()=>c.host.kill(),15000);
    if(await c.closed!==0) process.exitCode=1;
    clearTimeout(kill);
  }
}
if(!process.exitCode) console.log(JSON.stringify({pair:targets.map(t=>t.label),credentials:platform?"platform":"software",
  registered:2,refreshed:3,revoked:3,endorsements:1,proofs:2,replaysDenied:2,migrations:1}));
