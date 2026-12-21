import { workerMailbox } from "./worker-mailbox.mjs";
import { init } from "./node_modules/@php-wasm/web-8-4/asyncify/php_8_4.js";

onmessage = async ({data: {role, buffer}}) => {
  const lines = [];
  try {
    const host = workerMailbox(buffer);
    let php;
    await new Promise((resolve, reject) => {
      php = init("WORKER", {
        ENV: {}, noInitialRun: true, locateFile: path => path,
        printErr: line => lines.push(line),
        print: line => line === "ready" ? host.ready() : lines.push(line),
        onRuntimeInitialized: resolve, onAbort: reject,
      });
    });
    const fs = php.FS;
    let line = "";
    fs.createDevice("/dev", "report", null, byte => {
      if (byte === 10) {
        if (line === "ready") host.ready();
        else lines.push(line);
        line = "";
      } else line += String.fromCharCode(byte);
    });
    fs.mkdirTree("/app/examples");
    fs.mkdirTree("/app/grpcdc");
    const files = [
      "grpcdc",
      ...["channel", "codec", "dynamic", "endpoint", "loopback", "server",
        "sidecar", "structdc", "wire_gen"].map(name => "grpcdc/" + name),
      ...["echo_pb", "echo_grpc_dc", "echo_service", "echo_client_stdio", "stdio"].map(name => "examples/" + name),
      "examples/worker",
    ];
    await Promise.all(files.map(async path => {
      const url = path === "examples/worker" ? "../wasm/php/echo.php" : "../php/" + path + ".php";
      const res = await fetch(url);
      if (!res.ok) throw Error("could not load " + path);
      fs.writeFile("/app/" + path + ".php", await res.text());
    }));
    // PHP streams can split a message across reads and writes.
    let input = [], pos = 0, size = 0, output, written = 0;
    const dev = fs.makedev(80, 1);
    fs.registerDevice(dev, {
      read(stream, target, offset, length) {
        if (pos === input.length) {
          const frame = host.receive(5);
          if (frame === false) return 0;
          input = new Uint8Array(4 + (frame?.length ?? 0));
          new DataView(input.buffer).setUint32(0, input.length - 4);
          if (frame) input.set(frame, 4);
          pos = 0;
        }
        const n = Math.min(input.length - pos, length);
        target.set(input.subarray(pos, pos + n), offset);
        pos += n;
        return n;
      },
    });
    fs.mkdev("/dev/receive", dev);
    fs.createDevice("/dev", "send", null, byte => {
      if (written < 4) {
        size = size * 256 + byte;
        if (++written === 4) output = new Uint8Array(size);
      } else {
        output[written++ - 4] = byte;
        if (written === size + 4) {
          host.send(output);
          written = size = 0;
        }
      }
    });
    for (const arg of ["php", "-n", "/app/examples/worker.php", role]) {
      php.ccall("wasm_add_cli_arg", null, ["string"], [arg]);
    }
    try {
      await php.ccall("run_cli", null, [], [], {async:true});
    } catch (exit) {
      if (exit.status !== 0) throw exit;
    }
    if (role === "server") throw Error("server exited");
    postMessage({type: "done", lines});
  } catch (error) { postMessage({type:"error", message:[String(error), ...lines].join(" ")}); }
};
