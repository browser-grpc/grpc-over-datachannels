// Verify actual artifacts from the browser in an empty directory. In
// particular, never resolve Cargo path dependencies against the source tree.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {copyFile,mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {assertRacketVia,downloadZip,openGenerator,runWebapp} from "./webapp-harness.mjs";
import {ROOT} from "./harness.mjs";

const run=promisify(execFile);

async function checkSdk(entries) {
  const dir=await mkdtemp(join(tmpdir(),"dc-standalone-"));
  try {
    for (const [name,data] of entries) {
      const file=join(dir,name);
      assert.ok(file.startsWith(dir+"/"));
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,data);
    }
    // Go, Rust and JS run below. Compile or import all other generated
    // clients and servers without the SDKs available in the checkout.
    const sdk=await run("python3",[join(ROOT,"scripts/test-sdk-zip.py"),dir],
      {cwd:dir,timeout:900000,maxBuffer:4*1024*1024});
    console.log(sdk.stdout.trim());
    const js=await import(pathToFileURL(join(dir,"runtime/js/rust_backend.js")).href);
    const codec=await import(pathToFileURL(join(dir,"runtime/js/codec.js")).href);
    const binding=entries.get("gen/js/echo.dcs1.json");
    const schema=await js.loadDcs1Schema(pathToFileURL(join(dir,"assets/app")+"/"),binding);
    const path="/echo.Echo/Unary", pb=Uint8Array.of(10,2,104,105);
    try {
      const wire=schema.toStruct(path,true,pb);
      assert.equal(new TextDecoder().decode(wire.slice(0,4)),"DCS1");
      assert.deepEqual(schema.toProtobuf(path,true,wire),pb);
    } finally { schema.free(); }

    // A service descriptor must include its imported enums. Exercise
    // the generated modules and the standalone codec from the same ZIP.
    const {Color}=await import(pathToFileURL(join(dir,"gen/js/colors_pb.js")).href);
    const {Stroke}=await import(pathToFileURL(join(dir,"gen/js/brush_pb.js")).href);
    const brush=await js.loadDcs1Schema(pathToFileURL(join(dir,"assets/app")+"/"),entries.get("gen/js/brush.dcs1.json"));
    try {
      const path="/paint.Brush/Draw";
      const red=Stroke.encode(new Stroke({color:Color.RED}));
      const roundTrip=brush.toProtobuf(path,true,brush.toStruct(path,true,red));
      assert.equal(Stroke.decode(roundTrip).color,1);
      const drawing=Stroke.decode(red);
      const independent=Stroke.encodeStruct(drawing);
      const baseURL=pathToFileURL(join(dir,"assets/app")+"/");
      const restore=await js.installRustStructCodec(baseURL);
      const control=await js.installRustControl(baseURL);
      try {
        assert.equal(codec.parseTimeout("1n"),0.000001);
        assert.equal(codec.encodeTimeout(100000001),"100001S");
        assert.deepEqual(Stroke.encodeStruct(drawing),independent);
        assert.equal(Stroke.decodeStruct(independent).color,1);
      } finally { control(); restore(); }
    } finally { brush.free(); }

    // Reuse the generated ABI test. Its descriptor comes from the ZIP and
    // both the native shared library and the Go module are built here.
    const go=join(dir,"runtime/go"),rust=join(dir,"runtime/rust");
    const target=join(dir,"target"),lib=join(target,"debug");
    const env={...process.env,GOWORK:"off",CARGO_TARGET_DIR:target,
      CARGO_BUILD_JOBS:process.env.CARGO_BUILD_JOBS || "2"};
    for (const CGO_ENABLED of ["0", "1"]) {
      await run("go",["build","./..."],{cwd:go,env:{...env,CGO_ENABLED}});
    }
    await run("cargo",["build","--all-features"],{cwd:rust,env,timeout:300000});
    // The native stdio tool must never enable process I/O in a Wasm SDK.
    await run("cargo",["check","--locked","--all-features","--target","wasm32-unknown-unknown"],
      {cwd:rust,env,timeout:300000});
    // A successful library build alone misses stubs whose generated
    // messages lack the SDK trait. Use the Echo pair exactly as packaged.
    await mkdir(join(rust,"examples"),{recursive:true});
    await writeFile(join(rust,"examples/sdk.rs"),`
#[path="../../../gen/rust/echo_pb.rs"] mod pb;
#[path="../../../gen/rust/echo_grpc_dc.rs"] mod stub;
fn main() {
    let request = pb::EchoRequest { message: "zip".into(), ..Default::default() };
    let bytes = <pb::EchoRequest as grpc_dc::Message>::encode(&request);
    let decoded = <pb::EchoRequest as grpc_dc::Message>::decode(&bytes).unwrap();
    assert_eq!(decoded, request);
}
`);
    await run("cargo",["run","--locked","--all-features","--example","sdk"],
      {cwd:rust,env,timeout:300000});
    const fixture=join(dir,"runtime/fixtures");
    await mkdir(fixture);
    const descriptor=JSON.parse(entries.get("gen/go/echo.dcs1.json"));
    await writeFile(join(fixture,"echo_descriptor_set.bin"),Buffer.from(descriptor.descriptorHex,"hex"));
    await copyFile(join(ROOT,"go/dcs1_ffi_test.go"),join(go,"dcs1_ffi_test.go"));
    for(const [file,data] of entries) if(file.startsWith("gen/go/") && file.endsWith(".go")) {
      const pkg=/^package (\w+)$/m.exec(data.toString())?.[1];
      assert.ok(["echo","paint"].includes(pkg),file);
      await mkdir(join(go,pkg),{recursive:true});
      await writeFile(join(go,pkg,file.slice("gen/go/".length)),data);
    }
    await run("go",["test","-count=1","-tags","dc_dcs1","./..."],{cwd:go,env:{
      ...env,CGO_ENABLED:"1",CGO_LDFLAGS:"-L"+lib+" -Wl,-rpath,"+lib,
    }});
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

await runWebapp("DCS1 SDKs",async (engine,page,base)=>{
  await openGenerator(page,base);
  const langs=await page.locator("select[data-struct]").evaluateAll(els=>els.map(e=>e.dataset.struct));
  assert.ok(langs.includes("go") && langs.includes("rust") && langs.includes("js"));
  const generate=async(rustControls)=>{
    assert.equal(await page.isChecked("#rust-controls"), false);
    await page.setChecked("#rust-controls",rustControls);
    await page.setInputFiles("#upload",["colors.proto","brush.proto"].map(file=>join(ROOT,"fixtures/dcs1",file)));
    await page.waitForFunction(()=>document.querySelector("#tree").textContent.includes("Brush"));
    // Also link the typed methods to the SDK in this extracted project.
    await page.fill('input[data-param="js"]', "struct_codec=true,shared_pb=runtime");
    for (const lang of langs) await page.selectOption('select[data-struct="'+lang+'"]',"dcs1");
    const entries=await downloadZip(page);
    for (const ext of [".js","_bg.wasm"]) {
      assert.equal(entries.has("assets/app/dc_connect_wasm"+ext),rustControls);
      assert.ok(entries.has("assets/app/dc_bridge_wasm"+ext));
    }
    assert.deepEqual(JSON.parse(entries.get("manifest.json")).missing,[]);
    for (const lang of langs) {
      const binding=entries.get("gen/"+lang+"/echo.dcs1.json");
      assert.ok(binding,lang+" binding");
      assert.equal(JSON.parse(binding).codec,"dcs1");
      assert.equal(entries.has("gen/"+lang+"/colors.dcs1.json"),false);
      const brush=JSON.parse(entries.get("gen/"+lang+"/brush.dcs1.json"));
      assert.deepEqual(brush.methods.map(m=>m.path),["/paint.Brush/Draw"]);
    }
    return entries;
  };
  const full=await generate(true);
  await assertRacketVia(page,engine);
  await openGenerator(page,base,"?gen=js");
  const fallback=await generate(false);
  for (const [file,data] of full) {
    if(file.endsWith(".dcs1.json") || file.includes("/colors_pb.") || file==="gen/rust/echo_pb.rs") assert.deepEqual(fallback.get(file),data,file);
  }
  // The control-only option does not need the larger bridge.
  await page.fill('input[data-param="js"]', "");
  await page.check("#rust-controls");
  for (const selector of await page.locator("select[data-struct]").all()) {
    await selector.selectOption("off");
  }
  const controls=await downloadZip(page);
  assert.ok(controls.has("assets/app/dc_connect_wasm_bg.wasm"));
  assert.equal(controls.has("assets/app/dc_bridge_wasm_bg.wasm"),false);
  if (engine==="chromium") await checkSdk(full);
  console.log(engine,langs.length,"DCS1 bindings and JS fallback OK");
});
