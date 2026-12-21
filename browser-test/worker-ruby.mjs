import { workerMailbox } from "./worker-mailbox.mjs";
import "./node_modules/@ruby/3.4-wasm-wasi/dist/browser.umd.js";

onmessage = async ({data: {role, buffer}}) => {
  try {
    const host = workerMailbox(buffer);
    self.role = role;
    self.dcReady = host.ready;
    self.dcSend = str => host.send(Uint8Array.from(atob(str), c => c.charCodeAt(0)));
    self.dcReceive = timeout => {
      const data = host.receive(Number(timeout));
      if (data === null) return "timeout";
      if (data === false) return "closed";
      let str = "";
      for (let i = 0; i < data.length; i += 8192) {
        str += String.fromCharCode(...data.subarray(i, i + 8192));
      }
      return btoa(str);
    };
    const mod = await WebAssembly.compileStreaming(fetch("./node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm"));
    const {vm} = await self["ruby-wasm-wasi"].DefaultRubyVM(mod);
    vm.eval('require "js"; Dir.mkdir("/app"); Dir.mkdir("/app/grpcdc"); Dir.mkdir("/app/examples")');
    const files = [
      "grpcdc",
      ...["channel", "codec", "dynamic", "endpoint", "loopback", "server",
        "sidecar", "structdc", "wire_gen"].map(name => "grpcdc/" + name),
      ...["echo_pb", "echo_grpc_dc", "echo_service", "echo_client_stdio", "stdio"].map(name => "examples/" + name),
      "examples/worker",
    ];
    await Promise.all(files.map(async path => {
      const url = path === "examples/worker" ? "../wasm/ruby/echo.rb" : "../ruby/" + path + ".rb";
      const res = await fetch(url);
      if (!res.ok) throw Error("could not load " + path);
      self.source = await res.text();
      vm.eval('File.write("/app/' + path + '.rb", JS.global[:source].to_s)');
    }));
    delete self.source;
    vm.eval('require "/app/examples/worker"');
    postMessage({type: "done", lines: String(self.summary).trim().split(/\r?\n/)});
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
