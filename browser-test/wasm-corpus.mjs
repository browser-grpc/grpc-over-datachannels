// Run the native corpus through typed generated messages. Static binaries
// observe their linked archive. Managed workers use the Node preloader.
import {readFileSync, readdirSync, writeFileSync} from "node:fs";
import {wireFlags} from "../js/test/control-usage.mjs";
import {basename, dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const [lang, source, golden, second, inner, repeated, kind] = process.argv.slice(2);
const {grpcDcRust:host} = globalThis;
const read = path => readFileSync(path, "utf8");
const root = fileURLToPath(new URL("../", import.meta.url));

function copyPackage(folder, target, suffix, write) {
  for (const file of readdirSync(folder)) {
    if (file.endsWith(suffix)) write(target + "/" + file, read(join(folder, file)));
  }
}

async function runSwift() {
  const encoder = new TextEncoder();
  const data = [encoder.encode(golden), encoder.encode(second), readFileSync(inner), readFileSync(repeated)];
  const env = {
    read_fixture(index, dest, capacity) {
      const bytes = data[index];
      if (dest) {
        if (capacity !== bytes.length) throw Error("invalid fixture capacity");
        new Uint8Array(instance.exports.memory.buffer, dest, capacity).set(bytes);
      }
      return bytes.length;
    },
    js_now_ms: () => performance.now(),
  };
  const {instance} = await WebAssembly.instantiate(readFileSync(source), {env});
  const status = instance.exports.run_corpus(kind === "sfixed32" ? 1 : 0);
  if (status !== 0) throw Error("Swift Wasm driver exited " + status);
  return instance;
}

async function runWasi() {
  const {WASI} = await import("node:wasi");
  const wasi = new WASI({
    version: "preview1",
    args: [lang, golden, second, basename(inner), basename(repeated)],
    preopens: {".": lang === "lua" ? dirname(source) : dirname(inner)},
    env: lang === "lua" ? {LUA_PATH: "./examples/?.lua;./?.lua"} : {},
    returnOnExit: true,
  });
  const {instance} = await WebAssembly.instantiate(readFileSync(source), wasi.getImportObject());
  const status = wasi.start(instance);
  if (status !== 0) throw Error(lang + " WASI driver exited " + status);
  return instance;
}

if (["c", "cpp", "zig", "rust", "lua", "swift"].includes(lang)) {
  const instance = lang === "swift" ? await runSwift() : await runWasi();
  // The profile belongs to this instance. Loading the archive alone cannot
  // count as using the codec, nor can a call from a different worker.
  const bits = instance.exports.dc_wire_activity();
  const hits = Object.keys(wireFlags).filter(name => bits & wireFlags[name]);
  writeFileSync(process.env.GRPC_DC_JS_PROFILE, hits.join("\n") + "\n");
} else if (lang === "dart") {
  const {compile} = await import(source);
  const app = await compile(readFileSync(new URL("corpus.wasm", source)));
  const runtime = await app.instantiate();
  runtime.invokeMain(golden, second, read(inner), read(repeated));
} else if (lang === "kotlin") {
  const runtime = await import(source);
  runtime.bindRustControl(host);
  runtime.runCorpus(golden, second, read(inner), read(repeated));
} else if (lang === "csharp") {
  const {dotnet} = await import(source);
  const runtime = await dotnet.create();
  runtime.setModuleImports("rpc", {linked: () => true, control: host.invoke});
  const code = await runtime.runMain(runtime.getConfig().mainAssemblyName,
    [golden, second, read(inner), read(repeated)]);
  if (code !== 0) throw Error("WebAssembly .NET corpus exited with " + code);
} else if (lang === "java") {
  globalThis.self = globalThis;
  globalThis.rpc = {linked:() => true, control:host.invoke};
  const {main} = await import(source);
  await new Promise((resolve, reject) => {
    main([golden, second, read(inner), read(repeated)], result => {
      if (result instanceof Error) reject(result);
      else if (!globalThis.corpusDone) reject(Error("TeaVM corpus did not finish"));
      else resolve();
    });
  });
} else if (lang === "scala") {
  const mod = await import(source);
  mod.bindRustWire(host, host.structTranscode);
  mod.runCorpus(golden, second, read(inner), read(repeated));
} else if (lang === "python") {
  const {loadPyodide} = await import("pyodide");
  const py = await loadPyodide();
  function install(folder, target) {
    py.FS.mkdirTree(target);
    copyPackage(folder, target, ".py", (path, text) => py.FS.writeFile(path, text));
  }
  install(join(root, "python/grpcdc"), "/app/grpcdc");
  install(source, "/app");
  py.FS.writeFile("/inner", read(inner));
  py.FS.writeFile("/repeated", read(repeated));
  py.globals.set("args", ["main.py", golden, second, "/inner", "/repeated"]);
  py.globals.set("host", host);
  py.runPython(`
import sys
sys.path.insert(0, '/app')
sys.argv = args.to_py()
import grpcdc
grpcdc.use_rust_control(host=host)
`);
  py.runPython(read(join(root, "conformance/struct/drivers/python/main.py")));
} else if (lang === "ruby") {
  const {DefaultRubyVM} = await import("@ruby/wasm-wasi/dist/browser");
  const module = await WebAssembly.compile(readFileSync(new URL(
    "./node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm", import.meta.url)));
  const {vm} = await DefaultRubyVM(module);
  vm.eval('require "js"; Dir.mkdir("/app"); Dir.mkdir("/app/grpcdc"); $LOAD_PATH.unshift("/app")');
  function write(path, source) {
    globalThis.entry = {path, source};
    vm.eval('File.write(JS.global[:entry][:path].to_s, JS.global[:entry][:source].to_s)');
    delete globalThis.entry;
  }
  write("/app/grpcdc.rb", read(join(root, "ruby/grpcdc.rb")));
  copyPackage(join(root, "ruby/grpcdc"), "/app/grpcdc", ".rb", write);
  copyPackage(source, "/app", ".rb", write);
  write("/inner", read(inner));
  write("/repeated", read(repeated));
  globalThis.structGoldens = [golden, second];
  vm.eval(`require "grpcdc"
Grpcdc.use_rust_control(host: JS.global[:grpcDcRust])
ARGV.replace([JS.global[:structGoldens][0].to_s, JS.global[:structGoldens][1].to_s, "/inner", "/repeated"])`);
  vm.eval(read(join(root, "conformance/struct/drivers/ruby/main.rb")));
} else if (lang === "php") {
  const {createRequire} = await import("node:module");
  const {loadPhp, runPhp} = await import("./php-runtime.mjs");
  const {dependencyFilename} = await import("./node_modules/@php-wasm/web-8-4/asyncify/php_8_4.js");
  globalThis.require = createRequire(import.meta.url);
  globalThis.__dirname = root;
  const php = await loadPhp(host, {wasmBinary:readFileSync(new URL(dependencyFilename))}, "NODE");
  const write = (path, text) => php.FS.writeFile(path, text);
  for (const folder of ["grpcdc", "gen"]) {
    php.FS.mkdirTree("/app/" + folder);
    copyPackage(join(source, folder), "/app/" + folder, ".php", write);
  }
  write("/app/grpcdc.php", read(join(source, "grpcdc.php")));
  write("/inner", read(inner));
  write("/repeated", read(repeated));
  // The Node php-wasm backend writes directly to stdout. Require normal
  // return from the driver, including when PHP calls exit before run_cli unwinds.
  write("/run.php", '<?php require "/app/gen/main.php"; file_put_contents("/passed", "ok");');
  await runPhp(php, "/run.php", golden, second, "/inner", "/repeated", "wasm");
  if (php.FS.readFile("/passed", {encoding:"utf8"}) !== "ok") throw Error("PHP driver failed");
} else throw Error("unknown Wasm corpus driver " + lang);
