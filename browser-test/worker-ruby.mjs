import { loadEchoSources, workerInterop, workerRustHost } from "./worker-mailbox.mjs";
import "./node_modules/@ruby/3.4-wasm-wasi/dist/browser.umd.js";

onmessage = async ({data: {role, buffer, sdk}}) => {
  try {
    const host = workerInterop({role, buffer});
    self.role = role;
    self.dcReady = host.ready;
    self.dcSend = host.send;
    self.dcReceive = host.receive;
    self.grpcDcRust = await workerRustHost(sdk);
    const mod = await WebAssembly.compileStreaming(fetch("./node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm"));
    const {vm} = await self["ruby-wasm-wasi"].DefaultRubyVM(mod);
    vm.eval('require "js"; Dir.mkdir("/app"); Dir.mkdir("/app/grpcdc"); Dir.mkdir("/app/examples")');
    await loadEchoSources("ruby", (path, text) => {
      self.source = text;
      vm.eval('File.write("' + path + '", JS.global[:source].to_s)');
    });
    delete self.source;
    if (self.grpcDcRust) vm.eval('require "/app/grpcdc"; Grpcdc.use_rust_control(host: JS.global[:grpcDcRust])');
    vm.eval('require "/app/examples/worker"');
    postMessage({type: "done", lines: String(self.summary).trim().split(/\r?\n/)});
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
