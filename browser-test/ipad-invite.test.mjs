// The SSH/USB link transports the client file and invitation. There is no RPC proxy.
import {spawn} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {gatewayInfo,ipv6,stunEndpoints} from "../examples/rendezvous/routes.mjs";
import {createInterface} from "node:readline";
import {existsSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
import {join} from "node:path";
import {ipv6Check,checkBrowserV6} from "./invite-ipv6.mjs";
import {buildClient} from "./build-invite.mjs";
import {start} from "../examples/rendezvous/invite-server.mjs";
import {decodeInvite} from "../examples/rendezvous/invite.mjs";

const dir=mkdtempSync(join(tmpdir(),"direct-ipad-"));
const config=process.env.MOBILE_SSH_CONFIG||join(homedir(),".config/grpc-dc/mobile-ssh");
const script=readFileSync(new URL("../scripts/ipad-webdriver.py",import.meta.url),"utf8");
const driver=spawn("ssh",["-T","-o","BatchMode=yes","-o","ConnectTimeout=8",
  ...(existsSync(config)?["-F",config]:[]),"--",process.env.MOBILE_SSH_HOST||"grpc-dc-mobile",
  "exec python3 -u -c '"+script.replaceAll("'","'\\''")+"'"],{stdio:["pipe","pipe","inherit"]});
const lines=createInterface({input:driver.stdout})[Symbol.asyncIterator]();
async function call(script,args=[],async=false) {
  const timer=setTimeout(()=>driver.kill(),70000);
  try {
    if(script) driver.stdin.write(JSON.stringify({script,args,async})+"\n");
    const res=await lines.next();
    if(res.done) throw Error("iPad driver stopped");
    const value=JSON.parse(res.value);
    if(value?.error) throw Error(value.error);
    return value;
  } finally {clearTimeout(timer);}
}
let instance;
try {
  if(!(await call()).ready) throw Error("Safari unavailable");
  console.log("USB Safari connected");
  const html=readFileSync(await buildClient(dir),"utf8");
  await call("document.open();document.write(arguments[0]);document.close();",[html]);
  console.log("Safari Web Crypto available:",await call("return !!window.crypto?.subtle"));
  const servers=await stunEndpoints();
  instance=await start({out:dir,servers});
  const invite=readFileSync(join(instance.dir,"message.txt"),"utf8");
  const distinct=await call(`
    const [ip,done]=arguments;
    const pc=new RTCPeerConnection({iceServers:[{urls:["stun:stun.l.google.com:19302","stun:stun.cloudflare.com:3478"]}]});
    const ips=new Set();
    const finish=()=>{clearTimeout(timer);pc.onicecandidate=null;pc.close();done(ips.size?(ips.has(ip)?"same":"distinct"):"unknown");};
    const timer=setTimeout(finish,9000);
    pc.onicecandidate=e=>{
      const c=e.candidate;
      if(!c) return finish();
      if(c.type==="srflx" && c.address?.includes(".")) ips.add(c.address);
    };
    pc.createDataChannel("check");
    pc.createOffer().then(d=>pc.setLocalDescription(d)).catch(finish);
  `,[decodeInvite(invite).descriptor.host],true);
  console.log("Independent public IPv4 check:",distinct);
  async function diagnose() {
    const address=ipv6(process.env.DIRECT_INTERFACE);
    if(!address) {console.log("No global IPv6 address on the host");return false;}
    await instance.close();
    instance=await start({out:dir,address});
    const code=readFileSync(join(instance.dir,"message.txt"),"utf8");
    const probe=await ipv6Check(instance.socket,code);
    const result=await call("("+checkBrowserV6.toString()+")(arguments[0]).then(arguments[1]);",[probe.options],true);
    console.log("Safari IPv6 probe",result,"inbound ICE requests",probe.requests());
    return dial("IPv6",instance);
  }
  async function dial(label,server,two=false) {
    const text=readFileSync(join(server.dir,"message.txt"),"utf8");
    const started=await call(`
      const [text,two]=arguments,code=document.getElementById("code"),btn=document.getElementById("dial");
      code.value=text;code.dispatchEvent(new Event("input"));
      if(btn.disabled) return false;
      document.getElementById("two").checked=two;
      document.getElementById("seconds").value=45;
      document.getElementById("retries").value=0;
      btn.click();
      return true;
    `,[text,two]);
    if(!started) throw Error("Client could not load the invitation");
    let sent=false,reported=false;
    const deadline=Date.now()+70000;
    while(Date.now()<deadline) {
      await sleep(250);
      const state=await call(`return {
        ready:!document.getElementById("dial").disabled,
        result:document.getElementById("result").textContent,
        reply:document.getElementById("reply").textContent
      };`);
      if(!reported && state.result.includes("unavailable")) {
        console.log(label,state.result);
        reported=true;
      }
      if(state.ready) {
        console.log(label,state.result);
        if(two && !sent) console.log("No return code exchanged");
        return state.result.includes("4 RPC modes passed");
      }
      if(two && !sent && state.reply) {
        await server.acceptReply(state.reply);
        sent=true;
        console.log("Returned the browser candidate over USB");
      }
    }
    throw Error("Safari did not complete the call");
  }
  if(distinct!=="distinct") {
    await instance.close();
    const {local}=await gatewayInfo();
    instance=await start({out:dir,address:local,fixture:true});
    await dial("Local control",instance);
    await diagnose();
    console.error("Cross-network test requires a distinct public address");
    process.exitCode=1;
  } else {
    const direct=await dial("IPv4",instance);
    const returned=!direct && await dial("IPv4 with return code",instance,true);
    const v6=await diagnose();
    if(!direct && !returned && !v6) process.exitCode=1;
  }
} finally {
  await instance?.close();
  driver.stdin.end();
  const timer=setTimeout(()=>driver.kill(),10000);
  timer.unref();
  rmSync(dir,{recursive:true,force:true});
}
