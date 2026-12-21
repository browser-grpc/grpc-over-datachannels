import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {PassThrough} from "node:stream";
import {EventEmitter} from "node:events";
import {setTimeout as wait} from "node:timers/promises";
import {iphones,summarize,watchNavigation} from "./mobile.mjs";

const phone={state:"Booted",isAvailable:true,deviceTypeIdentifier:"sim.iPhone-16",udid:"one"};
test("one running phone per iOS runtime, no fallback to tablets or powered-off devices",()=>{
  const devices={
    "sim.xrOS-2-4":[phone],
    "sim.iOS-18-5":[{...phone,udid:"two"}],
    "sim.iOS-18-4":[{...phone,deviceTypeIdentifier:"sim.iPad-1"},phone,{...phone,udid:"three"}],
    "sim.iOS-17-0":[{...phone,state:"Shutdown"}]
  };
  assert.deepEqual(iphones({devices}).map(t=>[t.label,t.device]),[["iOS 18.4","one"],["iOS 18.5","two"]]);
  assert.deepEqual(iphones({devices},["17.0","18.4"]).map(t=>t.boot),[true,false]);
  assert.throws(()=>iphones({devices},["18.5","19.1"]),/No available iPhone/);
  assert.throws(()=>iphones({devices:{"sim.iOS-18-5":[{...phone,isAvailable:false}]}}),/Boot/);
});

test("separate cold start, require all verified samples in order and the expected mobile browser",()=>{
  const target={platform:"android",label:"Android 15"};
  const checks={wallet:true,dataChannel:true,webAuthn:true,browser:"chrome"};
  const rows=[500,30,20,10,100].map((proveMs,i)=>({proveMs,verifyMs:1,sample:i+1}));
  const result=summarize(target,checks,rows,5);
  assert.equal(result.firstMs,500);
  assert.equal(result.warmMedianMs,25);
  assert.equal(summarize(target,checks,rows.slice(0,1),1).warmMedianMs,null);
  assert.throws(()=>summarize(target,checks,rows,6),/Incomplete/);
  assert.throws(()=>summarize(target,checks,rows.toReversed(),5),/Incomplete/);
  for(const key of Object.keys(checks))
    assert.throws(()=>summarize(target,{...checks,[key]:false},rows,5),/Expected chrome/);
});

test("an unavailable requested target fails the command",()=>{
  const cwd=new URL(".",import.meta.url);
  assert.throws(()=>execFileSync(process.execPath,["mobile.mjs"],{cwd,stdio:"pipe",
    env:{...process.env,MOBILE_TARGETS:"ios",MOBILE_SSH_HOST:"",MOBILE_SIMCTL:"",PATH:"/nonexistent"}}),
    error=>error.status===1 && /xcrun/.test(error.stderr));
});

test("host releases only its own ports and simulators, including on launch failure",t=>{
  const dir=mkdtempSync(join(tmpdir(),"mobile-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls=join(dir,"calls");
  const run=(platform,boot="",fail="",input="")=>{
    writeFileSync(calls,"");
    const result=spawnSync("bash",["mobile-host.sh",platform,platform==="ios"?"phone":"",
      "http://localhost:12345/test/#mobile","12345",dir,"",boot],{
      cwd:new URL(".",import.meta.url),env:{...process.env,MOBILE_SIMCTL:"",PATH:dir+":"+process.env.PATH,calls,fail},
      input,timeout:5000
    });
    assert.equal(result.status,fail && fail !== "cold" ? 1 : 0,result.stderr.toString());
    return readFileSync(calls,"utf8");
  };
  for(const name of ["xcrun","adb"]){
    writeFileSync(join(dir,name),`#!/bin/bash
echo "$*" >> "$calls"
case "$*" in
  devices) printf 'emulator-5560 device\\nusb-test device\\n' ;;
  *"reverse --no-rebind"*) [[ $fail != port ]] ;;
  *"am start"*|*"openurl"*)
    if [[ $fail == cold ]]; then [[ $(grep -c "am start" "$calls") -ge 2 ]]
    else [[ $fail != launch ]]; fi ;;
esac
`,{mode:0o700});
  }
  assert.doesNotMatch(run("ios"),/shutdown/);
  assert.match(run("ios","boot","launch"),/shutdown phone/);
  assert.doesNotMatch(run("android","","port"),/--remove/);
  const log=run("android","","launch");
  assert.match(log,/-s emulator-5560 reverse --remove tcp:12345/);
  assert.doesNotMatch(log,/usb-test|emu kill/);
  assert.equal(log.match(/am start/g).length,2);
  assert.equal(run("android","","cold").match(/am start/g).length,2);
  const retry=run("android","","","reopen\n");
  const launches=retry.split("\n").filter(line=>line.includes("am start"));
  assert.equal(launches.length,2);
  assert.equal(launches[0],launches[1]);
  assert.match(launches[1],/12345\/test\/#mobile/);
});

test("Chrome retries a missed navigation once and never reloads an active test",async()=>{
  for(const event of ["loaded","close",null]){
    const host=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    watchNavigation(host,5);
    host.stdout.write("Android 15\nrea");
    host.stdout.write("dy\n");
    if(event) host.emit(event);
    await wait(20);
    host.stdout.end("ready\n");
    await wait(20);
    assert.equal(host.stdin.read()?.toString()??"",event?"":"reopen\n");
  }
});

test("SSH discovery and launch share the selected simulator tool",t=>{
  const dir=mkdtempSync(join(tmpdir(),"mobile-ssh-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls=join(dir,"calls");
  const tool=join(dir,"Mac's tools");
  writeFileSync(tool,`#!/bin/bash
echo "$*" >> "$calls"
if [[ $1 == list ]]; then
  echo '${JSON.stringify({devices:{"com.apple.CoreSimulator.SimRuntime.iOS-18-5":[phone]}})}'
fi
`,{mode:0o700});
  // Execute the same remote shell command locally, including its quoting.
  writeFileSync(join(dir,"ssh"),'#!/bin/bash\nexec bash -c "${!#}"\n',{mode:0o700});
  execFileSync(process.execPath,["--input-type=module","-e",`
    import {discover,open} from "./mobile.mjs";
    import {once} from "node:events";
    const host=open(discover("ios")[0],"http://localhost:12345/probe");
    host.stdin.end();
    const [status]=await once(host,"close");
    if(status!==0) process.exit(1);
  `],{cwd:new URL(".",import.meta.url),timeout:5000,env:{...process.env,calls,
    MOBILE_SIMCTL:tool,MOBILE_SSH_HOST:"test-mac",MOBILE_IOS_VERSIONS:"18.5",PATH:dir+":"+process.env.PATH}});
  assert.equal(readFileSync(calls,"utf8"),"list devices available -j\nopenurl one http://localhost:12345/probe#mobile\n");
});

test("the signed-out test uses a disposable AVD and refuses an existing account",t=>{
  const dir=mkdtempSync(join(tmpdir(),"mobile-avd-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls=join(dir,"calls");
  writeFileSync(join(dir,"emulator"),'#!/bin/bash\necho "$*" >> "$calls"\nexec sleep .3\n',{mode:0o700});
  writeFileSync(join(dir,"adb"),`#!/bin/bash
echo "$*" >> "$calls"
case "$*" in
  devices) echo "emulator-5596 device" ;;
  *getprop*) echo 1 ;;
  *"dumpsys account"*) echo "  Accounts: $count" ;;
esac
`,{mode:0o700});
  for(const count of [0,1]) {
    writeFileSync(calls,"");
    const result=spawnSync("bash",["mobile-host.sh","android","test-avd",
      "http://localhost:12345/test/#mobile","12345",dir,"","","","signed-out"],{
      cwd:new URL(".",import.meta.url),env:{...process.env,PATH:dir+":"+process.env.PATH,calls,count},
      input:"",timeout:5000
    });
    assert.equal(result.status,count,result.stderr.toString());
    const log=readFileSync(calls,"utf8");
    assert.match(log,/-avd test-avd .*?-read-only/);
    assert.match(log,/-s emulator-5584 shell -n dumpsys account/);
    assert.doesNotMatch(log,/-s emulator-5596/);
    assert.equal(log.includes("am start"),!count);
  }
});
