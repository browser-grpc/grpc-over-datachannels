// Use a fresh descriptor with unrelated method names and the four wire shapes.
import assert from "node:assert/strict";
import {execFile,execFileSync} from "node:child_process";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Server} from "../js/src/server.js";
import {createEchoService} from "../js/examples/echo_grpc_dc.js";
import {EchoResponse} from "../js/examples/echo_pb.js";
import {start} from "../examples/rendezvous/invite-server.mjs";

const out=mkdtempSync(join(tmpdir(),"mobile-schema-"));
const root=join(out,"generated"),schema=join(out,"schema.bin");
const pkg="demo.Mailbox", names=["Get","Watch","Upload","Chat"];
const app=new Server();
const service=createEchoService({
  unary:req=>new EchoResponse({message:req.message}),
  async *serverStream(req){yield new EchoResponse({message:req.message});yield new EchoResponse({message:req.message});},
  async clientStream(reqs){let s="";for await(const r of reqs)s+=r.message;return new EchoResponse({message:s});},
  async *bidi(reqs){for await(const r of reqs)yield new EchoResponse({message:r.message});}
});
service.name=pkg;
Object.values(service.methods).forEach((m,i)=>m.path="/"+pkg+"/"+names[i]);
app.addService(service);
let listener;
try {
  writeFileSync(join(out,"demo.proto"),`syntax="proto3"; package demo;
    message Item { string message=1; }
    service Mailbox {
      rpc Get(Item) returns(Item);
      rpc Watch(Item) returns(stream Item);
      rpc Upload(stream Item) returns(Item);
      rpc Chat(stream Item) returns(stream Item);
    }`);
  execFileSync("protoc",["-I"+out,"--descriptor_set_out="+schema,join(out,"demo.proto")]);
  execFileSync("bash",["scripts/generate-mobile.sh",schema,root]);
  const target=join(out,"target");
  execFileSync("cargo",["build","--locked","--manifest-path",join(root,"apps/invite-ios/Cargo.toml"),"--target-dir",target],{stdio:"inherit"});
  listener=await start({out,address:"127.0.0.1",fixture:true,dual:"::1",serve:dc=>app.serve(dc)});
  const code=readFileSync(join(listener.dir,"message.txt"),"utf8");
  assert.ok(code.startsWith("grpc-dc://dial/3/"));
  const b=s=>Buffer.from([10,s.length,...Buffer.from(s)]).toString("base64");
  for(const [i,method] of names.entries()) {
    const env={...process.env,RPC_METHOD:"/"+pkg+"/"+method,RPC_BODY:i<2?b("a"):b("a")+"\n"+b("b")};
    const response=await new Promise((resolve,reject)=>{
      const child=execFile(join(target,"debug/invite-ios"),[],{env,timeout:30000},(e,text)=>e?reject(e):resolve(text.trim()));
      child.stdin.end(code+" -\n");
    });
    assert.equal(response,[[b("a")],[b("a"),b("a")],[b("ab")],[b("a"),b("b")]][i].join("\n"));
    console.log(pkg,method,"passed");
  }
} finally {await listener?.close();rmSync(out,{recursive:true,force:true});}
