import { loadEchoSources, workerMailbox, workerRustHost } from "./worker-mailbox.mjs";
import { loadPhp, runPhp } from "./php-runtime.mjs";

onmessage = async ({data: {role, buffer, sdk}}) => {
  const lines = [];
  try {
    const host = workerMailbox(buffer);
    const core = await workerRustHost(sdk);
    const php = await loadPhp(core, {
      printErr: line => lines.push(line),
      print: line => line === "ready" ? host.ready() : lines.push(line),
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
    await loadEchoSources("php", (path, text) => {
      fs.writeFile(path, text);
    });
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
    await runPhp(php, "/app/examples/worker.php", role, core ? "rust" : "");
    if (role === "server") throw Error("server exited");
    postMessage({type: "done", lines});
  } catch (error) { postMessage({type:"error", message:[String(error), ...lines].join(" ")}); }
};
