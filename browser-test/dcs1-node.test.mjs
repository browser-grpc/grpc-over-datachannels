// Exercise the HTTP entry points shipped in standalone applications. The
// grpc-go oracle implements the Echo layout without using any grpc-dc codec.
import assert from "node:assert/strict";
import test from "node:test";
import {execFile,spawn} from "node:child_process";
import {once} from "node:events";
import {readFileSync} from "node:fs";
import {createServer} from "node:http";
import {createServer as h2} from "node:http2";
import {promisify} from "node:util";
import {loadDcs1Schema} from "../js/src/rust_backend.js";
import {adapter,enableSockets,grpcClient} from "./app-http-entry.mjs";
import {httpClient,rpcMethods} from "./connect-web-entry.mjs";

const oracle=process.env.GRPC_GO_DCS1;
const fds=readFileSync("fixtures/echo_descriptor_set.bin");
const methods=rpcMethods(fds);
const schema=await loadDcs1Schema(new URL("./dc_bridge_gen/",import.meta.url),fds);
const path=name=>"/echo.Echo/"+name;
const all=async values=>{const out=[]; for await(const value of values) out.push(value); return out;};
const done=new Set();
async function* dispatch(method,requests,ctx) {
  assert.equal(ctx.metadata["dc-struct-schema"],undefined);
  assert.equal(ctx.metadata["x-echo"],"meta");
  const name=method.split("/").pop();
  done.add(name);
  const parts=[];
  for await (const r of requests) {
    if (r.message==="fail") throw Object.assign(Error("asked to fail"),{code:3});
    if (name==="Unary") yield {message:"echo: "+r.message+" ["+ctx.metadata["x-echo"]+"]"};
    if (name==="Bidi") yield {message:r.message,index:parts.length};
    if (name==="ServerStream") for (let i=0;i<r.count;i++) yield {message:r.message,index:i};
    parts.push(r.message);
  }
  if (name==="ClientStream") yield {message:parts.join("+"),index:parts.length};
}
const options={headers:{"x-echo":"meta"},timeoutMs:5000};
async function exercise(call) {
  for (const [name,expected] of [["Unary",["echo: a [meta]"]],["ServerStream",["a","a"]],
    ["ClientStream",["a+b"]],["Bidi",["a","b"]]]) {
    const input=[{message:"a",count:2}];
    if (name==="ClientStream" || name==="Bidi") input.push({message:"b"});
    const rows=await all(call(path(name),input,options,true));
    assert.deepEqual(rows.map(r=>r.message),expected,name);
  }
  await assert.rejects(all(call(path("Unary"),[{message:"fail"}],options,true)),{code:3});
}

async function listen(t,server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  return "127.0.0.1:"+server.address().port;
}

test("Node Connect HTTP and WebSocket use matching DCS1 schemas and keep stock clients",async t=>{
  const server=createServer(adapter(methods,dispatch,schema));
  enableSockets(server,methods,dispatch,()=>true,schema);
  const base="http://"+await listen(t,server);
  for (const codec of [undefined,schema]) await exercise(httpClient(methods,base,"connect",codec));
  const wrong=Buffer.from(fds);
  const at=wrong.indexOf(Buffer.from("count"));
  assert.ok(at>0);
  wrong[at]="x".charCodeAt(0);
  const changed=await loadDcs1Schema(new URL("./dc_bridge_gen/",import.meta.url),wrong);
  t.after(()=>changed.free());
  const call=httpClient(methods,base,"connect",changed);
  done.clear();
  for (const method of methods.keys()) {
    await assert.rejects(all(call(method,[{message:"a"}],options,true)),{code:9});
  }
  assert.equal(done.size,0,"no mismatched request reached a handler");
});

test("Node gRPC HTTP/2 uses DCS1 and keeps stock clients",async t=>{
  const addr=await listen(t,h2(adapter(methods,dispatch,schema)));
  for (const codec of [undefined,schema]) await exercise(grpcClient(methods,"http://"+addr,codec));
});

if (oracle) {
  test("grpc-go → Node, gzip requests, method mismatches and status",{timeout:30000},async t=>{
    const addr=await listen(t,h2(adapter(methods,dispatch,schema)));
    for (const flags of [[],["-dcs1"]]) {
      done.clear();
      const {stdout}=await promisify(execFile)(oracle,["-target",addr,...flags],{timeout:12000});
      assert.match(stdout,/four modes/);
      assert.equal(done.size,4);
    }
  });
  test("Node → grpc-go independent codec and trailers",{timeout:30000},async t=>{
    const child=spawn(oracle,["-listen","127.0.0.1:0","-dcs1"],{stdio:["ignore","pipe","inherit"]});
    t.after(()=>{child.kill();});
    const [line]=await once(child.stdout,"data");
    const addr=String(line).trim().match(/^ready (127\.0\.0\.1:\d+)$/)[1];
    const call=grpcClient(methods,"http://"+addr,schema);
    await exercise(call);
    let end;
    await all(call(path("Unary"),[{message:"hello"}],{...options,onTrailer:md=>{end=md;}}));
    assert.equal(end.get("x-oracle-end"),"yes");
  });
}
test.after(()=>schema.free());
