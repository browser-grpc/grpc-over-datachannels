import { loadPyodide } from "./node_modules/pyodide/pyodide.mjs";
import { workerMailbox } from "./worker-mailbox.mjs";

onmessage = async ({data: {role, buffer}}) => {
  try {
    const logs = [];
    const py = await loadPyodide({
      indexURL: new URL("./node_modules/pyodide/", import.meta.url).href,
      stderr: line => logs.push(line),
    });
    const host = workerMailbox(buffer);
    py.registerJsModule("browser_transport", {
      ...host,
      receive(timeoutMs) { return host.receive(timeoutMs) ?? undefined; },
      send(data) { host.send(new Uint8Array(data.toJs())); },
    });
    py.FS.mkdirTree("/app/grpcdc");
    const modules = ["__init__", "channel", "codec", "dynamic", "endpoint", "http2",
      "loopback", "server", "sidecar", "structdc", "wire_gen"];
    const files = [
      ...modules.map(name => ["python/grpcdc/" + name, "grpcdc/" + name]),
      ...["echo_pb", "echo_grpc_dc", "echo_service", "echo_client_stdio", "stdio"]
        .map(name => ["python/examples/" + name, name]),
      ["wasm/python/echo", "browser_echo"],
    ];
    await Promise.all(files.map(async ([source, dest]) => {
      const response = await fetch("../" + source + ".py");
      if (!response.ok) throw Error("could not load " + source);
      py.FS.writeFile("/app/" + dest + ".py", await response.text());
    }));
    py.globals.set("role", role);
    py.runPython("import sys; sys.path.insert(0, '/app'); import browser_echo; browser_echo.run(role)");
    postMessage({type: "done", lines: logs});
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
