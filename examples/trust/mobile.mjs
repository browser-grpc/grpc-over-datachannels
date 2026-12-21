// The benchmark and verifier run here. Only the browser and port forwarding
// run on the optional SSH host. SDK and AVD paths belong to that host.
import {execFileSync, spawn} from "node:child_process";
import {readFileSync} from "node:fs";
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";
import {once} from "node:events";

const env=process.env;
const ssh=env.MOBILE_SSH_HOST;
const options=["-o","BatchMode=yes","-o","ConnectTimeout=10","-o","ExitOnForwardFailure=yes"];
if(env.MOBILE_SSH_CONFIG) options.push("-F",env.MOBILE_SSH_CONFIG);
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const hostScript=readFileSync(new URL("./mobile-host.sh",import.meta.url),"utf8");

export function iphones({devices},versions){
  const targets=[];
  for(const [runtime,phones] of Object.entries(devices).sort()){
    const version=runtime.match(/\.iOS-([\d-]+)$/)?.[1];
    if(!version) continue;
    const os=version.replaceAll("-",".");
    if(versions && !versions.includes(os)) continue;
    const available=phones.filter(p=>p.isAvailable && p.deviceTypeIdentifier.includes(".iPhone-"));
    const phone=available.find(p=>p.state==="Booted") || (versions && available.find(p=>p.state==="Shutdown"));
    if(phone) targets.push({platform:"ios",device:phone.udid,label:"iOS "+os,boot:phone.state==="Shutdown"});
  }
  for(const version of versions ?? []){
    if(!targets.some(t=>t.label==="iOS "+version)) throw Error("No available iPhone on iOS "+version);
  }
  if(!targets.length) throw Error("Boot an iPhone in Simulator first");
  return targets;
}

export function discover(platform){
  if(platform==="android") return [{platform,device:env.MOBILE_AVD || "",label:"Android"}];
  const tool=env.MOBILE_SIMCTL?[env.MOBILE_SIMCTL]:["xcrun","simctl"];
  const command=[...tool,"list","devices","available","-j"];
  const output=execFileSync(...(ssh?["ssh",[...options,"--",ssh,command.map(quote).join(" ")]]:[command[0],command.slice(1)]),
    {encoding:"utf8",timeout:30000});
  return iphones(JSON.parse(output),env.MOBILE_IOS_VERSIONS?.split(","));
}

export function open(target,url,forward=true){
  const port=new URL(url).port;
  const command=["bash","-c",hostScript,"mobile",target.platform,target.device,url+"#mobile",port,
    env.MOBILE_SDK || "",env.MOBILE_AVD_HOME || "",target.boot?"boot":"",env.MOBILE_PROFILE==="1"?"profile":""];
  if(target.platform==="android" && env.DIRECT_ANDROID_AVD) command.push("signed-out");
  if(ssh && target.platform==="ios" && env.MOBILE_SIMCTL)
    command.unshift("env","MOBILE_SIMCTL="+env.MOBILE_SIMCTL);
  const tunnel=forward?["-R","localhost:"+port+":127.0.0.1:"+port]:[];
  const args=ssh?["ssh",...options,...tunnel,"--",ssh,command.map(quote).join(" ")]:command;
  const host=spawn(args[0],args.slice(1),{stdio:["pipe","pipe","inherit"]});
  if(target.platform==="android") watchNavigation(host);
  return host;
}

// Android can report a successful VIEW intent while Chrome restores an
// earlier tab. Retry only the initial navigation, never an RPC or proof.
export function watchNavigation(host,delay=15000){
  let timer,loaded=false;
  const cancel=()=>{loaded=true;clearTimeout(timer);};
  host.once("close",cancel);
  host.once("loaded",cancel);
  host.stdin.on("error",()=>host.kill());
  createInterface({input:host.stdout}).on("line",msg=>{
    if(msg!=="ready" || loaded || timer) return;
    timer=setTimeout(()=>{
      if(host.stdin.writable) host.stdin.write("reopen\n");
    },delay);
  });
}

export function summarize(target,checks,rows,samples){
  const expected=target.platform==="ios"?"safari":"chrome";
  if(checks?.browser!==expected || !checks.wallet || !checks.dataChannel || !checks.webAuthn)
    throw Error("Expected "+expected+" with wallet, WebRTC and WebAuthn APIs");
  if(rows.length!==samples || rows.some((r,i)=>r.sample!==i+1 || !Number.isFinite(r.proveMs) || !Number.isFinite(r.verifyMs)))
    throw Error("Incomplete proof results");
  const warm=rows.slice(1).map(r=>r.proveMs).sort((a,b)=>a-b);
  const mid=Math.floor(warm.length/2);
  const median=warm.length?(warm[mid]+warm[Math.floor((warm.length-1)/2)])/2:null;
  return {target:target.label,...checks,firstMs:rows[0].proveMs,warmMedianMs:median,verified:rows.length,samples:rows};
}

async function run(target,samples){
  console.error("Checking "+target.label);
  const bench=spawn(process.execPath,["benchmark.mjs"],{cwd:new URL(".",import.meta.url),
    env:{...env,PORT:"0"},stdio:["ignore","pipe","inherit","ipc"]});
  const rows=[],memory=[];
  let host,closed,checks,ready=false,failure;
  bench.on("message",msg=>{if(msg==="loaded") host?.emit("loaded");});
  const stop=reason=>{failure=reason;bench.kill();};
  const interrupt=()=>stop("Interrupted");
  process.once("SIGTERM",interrupt);
  process.once("SIGINT",interrupt);
  const timer=setTimeout(()=>stop("Timed out waiting for the mobile browser"),240000);
  try {
    const done=once(bench,"close");
    for await(const line of createInterface({input:bench.stdout})){
      if(line.startsWith("http://localhost:")){
        host=open(target,line);
        closed=once(host,"close").then(([status])=>{
          if(!failure && bench.exitCode===null) stop("Browser host exited early");
          return status;
        },error=>{stop(error.message);return 1;});
        createInterface({input:host.stdout}).on("line",msg=>{
          if(msg==="ready") ready=true;
          const match=msg.match(/^pss (\d+) (\d+)$/);
          if(match) memory.push({pssKiB:Number(match[1]),processes:Number(match[2])});
          if(/^Android [\d.]+$/.test(msg)) target.label=msg;
        });
      } else {
        const data=JSON.parse(line);
        if(data.mobile) checks=data.mobile;
        else rows.push(data);
      }
    }
    const [status]=await done;
    if(failure || status!==0 || !ready) throw Error(failure || "Browser benchmark failed");
    const result=summarize(target,checks,rows,samples);
    if(target.platform==="android" && env.MOBILE_PROFILE==="1"){
      if(!memory.length) throw Error("No Android Chrome memory samples");
      result.chromePeakPssKiB=Math.max(...memory.map(m=>m.pssKiB));
      result.chromeMemory=memory;
    }
    return result;
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM",interrupt);
    process.off("SIGINT",interrupt);
    if(bench.exitCode===null) bench.kill();
    if(host){
      host.stdin.end();
      const timeout=setTimeout(()=>host.kill(),15000);
      const status=await closed;
      clearTimeout(timeout);
      if(!failure && status!==0) throw Error("Browser host cleanup failed");
    }
  }
}

async function main(){
  const platforms=(env.MOBILE_TARGETS ?? "ios").split(",");
  if(platforms.some(p=>!["ios","android"].includes(p))) throw Error("MOBILE_TARGETS expects ios,android");
  const samples=Number(env.SAMPLES ?? 5);
  if(!Number.isInteger(samples)||samples<1||samples>100) throw Error("Choose 1 to 100 samples");
  for(const platform of new Set(platforms)){
    let targets;
    try {targets=discover(platform);}
    catch(e){console.error(platform,e.message);process.exitCode=1;continue;}
    for(const target of targets){
      try {console.log(JSON.stringify(await run(target,samples)));}
      catch(e){
        console.error(target.label,e.message);
        process.exitCode=1;
        if(e.message==="Interrupted") return;
      }
    }
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
