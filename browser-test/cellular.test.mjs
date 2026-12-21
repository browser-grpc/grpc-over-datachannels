// USB WebDriver or an independent Chromium host over SSH. RPCs use WebRTC.
import {spawn} from "node:child_process";
import {appendFileSync,existsSync,readFileSync,mkdtempSync,rmSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
import {randomBytes} from "node:crypto";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createInterface} from "node:readline";
import {createInterface as prompt} from "node:readline/promises";
import {once} from "node:events";
import {build} from "esbuild";
import {launchBrowser} from "./harness.mjs";
import {configuration,openMesh} from "../examples/mesh/config.mjs";
import {PathUnavailable,publicOnly,verifyRoute,waitForPath} from "./cellular-ice.mjs";

const local=process.argv[2]==="--local";
const automatic=process.argv[2]==="--auto-handoff";
const handoff=automatic || process.argv[2]==="--handoff";
const sshRelay=process.argv[2]==="--ssh-relay";
const remoteHost=process.argv[2]==="--ssh" || sshRelay?process.env.INTERNET_SSH_HOST:null;
const label=local?"WebKit":remoteHost?"Remote Chromium":"iPad Safari";
const wifi=process.argv[2]==="--wifi";
if(process.argv[2] && !local && !handoff && !wifi && !remoteHost) throw Error("Invalid mode or missing INTERNET_SSH_HOST");
const rounds=Number(process.env.CELLULAR_ROUNDS||1);
if(!Number.isInteger(rounds) || rounds<1 || rounds>10) throw Error("Use 1 to 10 rounds");
if(automatic && rounds!==1) throw Error("Timed handoff requires a single round");
const iceServers=local?[]:[{urls:["stun:stun.l.google.com:19302","stun:stun.cloudflare.com:3478"]}];
const bundle=(await build({entryPoints:[fileURLToPath(new URL("./cellular-peer.mjs",import.meta.url))],
  bundle:true,write:false,minify:true,format:"iife"})).outputFiles[0].text;
const close=[];
async function desktop(engine) {
  const browser=await launchBrowser(engine);
  close.push(()=>browser.close());
  const page=await browser.newPage();
  await page.evaluate(bundle);
  return (method,...args)=>page.evaluate(([method,args])=>globalThis.cellTest[method](...args),[method,args]);
}
function commandChannel(child) {
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const exited=once(child,"close");
  close.push(async()=>{
    child.stdin.end();
    const cleanup=setTimeout(()=>child.kill(),10000);
    try {await exited;} finally {clearTimeout(cleanup);}
  });
  return async command=>{
    const timeout=setTimeout(()=>child.kill(),65000);
    try {
      if(command) child.stdin.write(JSON.stringify(command)+"\n");
      const line=await lines.next();
      if(line.done) throw Error("Browser driver closed");
      const result=JSON.parse(line.value);
      if(result?.error) throw Error(result.error);
      return result;
    } finally {clearTimeout(timeout);}
  };
}
function remote(host,config,command) {
  return commandChannel(spawn("ssh",["-T","-o","BatchMode=yes","-o","ConnectTimeout=8",
    "-o","ServerAliveInterval=10","-o","ServerAliveCountMax=3",
    ...(config?["-F",config]:[]),"--",host,command],{stdio:["pipe","pipe","inherit"]}));
}
function quote(source) {return "'"+source.replaceAll("'","'\\''")+"'";}
async function secondBrowser() {
  const file=new URL("./internet-peer.mjs",import.meta.url);
  const rpc=local?commandChannel(spawn(process.execPath,[fileURLToPath(file),"--local"],
    {stdio:["pipe","pipe","inherit"]})):
    remote(remoteHost,process.env.INTERNET_SSH_CONFIG,
      'cd "$HOME/.local/share/grpc-dc-internet" && exec node --input-type=module -e '+quote(readFileSync(file,"utf8")));
  if(!(await rpc()).ready || !(await rpc({bundle})).loaded) throw Error("Browser unavailable");
  return async(method,...args)=>(await rpc({method,args})).value;
}
async function ipad() {
  const config=process.env.MOBILE_SSH_CONFIG||join(homedir(),".config/grpc-dc/mobile-ssh");
  const host=process.env.MOBILE_SSH_HOST||"grpc-dc-mobile";
  const script=readFileSync(new URL("../scripts/ipad-webdriver.py",import.meta.url),"utf8");
  const rpc=remote(host,existsSync(config)?config:null,"exec python3 -u -c "+quote(script));
  if(!(await rpc()).ready) throw Error("Safari unavailable");
  console.log("USB iPad Safari connected");
  await rpc({script:bundle,args:[]});
  return async(method,...args)=>{
    const result=await rpc({async:true,args:[method,args],script:`
      const [method,args,done]=arguments;
      globalThis.cellTest[method](...args).then(value=>done({value:value??null}),
        error=>done({error:String(error.message)}));`});
    return result.value;
  };
}

async function connect(home,away,onWifi=false) {
  const offer=await home("describe",iceServers);
  const a=local?{sdp:offer}:publicOnly(offer,"Home");
  const answer=await away("describe",iceServers,onWifi?offer:a.sdp);
  const b=local?{sdp:answer}:publicOnly(answer,label,onWifi?undefined:a.ips);
  if(onWifi && ![...a.ips].some(ip=>b.ips.has(ip))) throw new PathUnavailable("No shared home IPv4 address");
  if(!local) console.log(onWifi?"Shared home IPv4 confirmed":"Distinct public IPv4 addresses, only server-reflexive candidates exchanged");
  await home("accept",onWifi?answer:b.sdp);
  return b.ips;
}

async function meshFixture(dir) {
  const nodes=[];
  const secret=randomBytes(32).toString("hex");
  for(const name of ["source","witness","receiver"]) {
    const node=await openMesh(configuration({GRPC_DC_MESH_ENABLED:1,GRPC_DC_MESH_ADVERTISE:1,
      GRPC_DC_MESH_PRIVACY:"private",GRPC_DC_MESH_SECRET:secret,GRPC_DC_MESH_QR:1,
      GRPC_DC_MESH_CLIENT_ASSIST:1,GRPC_DC_MESH_STATE:join(dir,name),GRPC_DC_MESH_PORT:0,
      GRPC_DC_MESH_TTL:600}),false);
    nodes.push(node);
    close.push(()=>node.close());
    await node.tick();
  }
  const [source,witness,receiver]=nodes;
  await source.join(witness.invitation());
  await source.tick();
  if(source.state!=="online" || receiver.state==="online") throw Error("Invalid initial fixture");
  return {source,receiver};
}

async function checkRelays(home,away) {
  if(!process.env.TURN_ICE_FILE) throw Error("Set TURN_ICE_FILE to temporary ICE credentials");
  const {exercise,turnServers}=await import("./carrier-room.mjs");
  const servers=turnServers(process.env.TURN_ICE_FILE);
  for(let round=1;round<=rounds;round++) {
    for(const [mode,server] of servers) {
      const result=await exercise([{call:home},{call:away}],mode,[server],false);
      console.log("Round "+round+" · remote Chromium · "+mode+" · four RPC modes each way");
      if(process.env.INTERNET_REPORT) appendFileSync(process.env.INTERNET_REPORT,
        JSON.stringify({...result,scope:"offsite relay",round})+"\n",{mode:0o600});
    }
  }
}

async function checkMesh(home,away,dir) {
  const {source,receiver}=await meshFixture(dir);
  for(let round=1;round<=rounds;round++) {
    const started=Date.now();
    const ips=await waitForPath(()=>connect(home,away,wifi),automatic?180000:30000);
    const contact=source.invitation();
    await home("check",contact);
    const route=await home("route");
    const selected=local || wifi?null:verifyRoute(route,ips);
    if(selected) console.log("Verified active public UDP route from Chromium ICE statistics");
    console.log("Chromium client passed unary, server stream, client stream and bidi");
    // Keep the received contact in the iPad page across a fresh negotiation.
    // The USB test driver never supplies the iPad with the signed record.
    if(local) {
      await connect(home,away);
    } else if(automatic) {
      console.log("Waiting for the timed hotspot switch back to home Wi-Fi");
      await waitForPath(()=>connect(home,away,true),180000,5000);
    } else if(handoff && round===rounds) {
      const terminal=prompt({input:process.stdin,output:process.stdout});
      try {
        await terminal.question("Turn off Personal Hotspot on the iPhone. Keep Safari running. Press Enter once the iPad rejoins home Wi-Fi. ",
          {signal:AbortSignal.timeout(240000)});
      } finally {terminal.close();}
      await waitForPath(()=>connect(home,away,true));
    }
    await away("check");
    console.log(label+" client passed unary, server stream, client stream and bidi");
    const carried=await home("received");
    if(carried!==contact) throw Error("Signed contact was not returned");
    await receiver.assist([carried]);
    await receiver.tick();
    if(receiver.state!=="online" || !receiver.dir.active.has(source.dir.s.id))
      throw Error("Mesh recovery failed");
    const switched=handoff && round===rounds;
    if(selected && !switched) verifyRoute(await home("route"),ips);
    if(process.env.INTERNET_REPORT && selected) {
      const metrics=switched?[]:[await home("measure"),await away("measure")];
      appendFileSync(process.env.INTERNET_REPORT,JSON.stringify({round,peer:label,
        selected,distinctIPv4:true,transport:"udp",returnPath:switched?"home":"internet",
        modes:["unary","serverStream","clientStream","bidi"],directions:2,
        contactReturned:true,receiverOnline:true,metrics,elapsedMs:Date.now()-started})+"\n");
    }
    console.log("Round "+round+" signed contact returned, local mesh receiver online");
  }
  console.log(local?"Local browser fixture passed":wifi?"Home iPad DataChannel passed":"Cross-network DataChannel passed");
}

const dir=mkdtempSync(join(tmpdir(),"grpc-dc-cell-"));
try {
  const away=local || remoteHost?await secondBrowser():await ipad();
  const home=await desktop("chromium");
  if(sshRelay) await checkRelays(home,away);
  else await checkMesh(home,away,dir);
} finally {
  try {await Promise.all(close.map(fn=>fn()));}
  finally {rmSync(dir,{recursive:true,force:true});}
}
