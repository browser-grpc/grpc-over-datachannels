import { loadPyodide } from "./node_modules/pyodide/pyodide.mjs";
import { loadEchoSources, workerMailbox, workerRustHost } from "./worker-mailbox.mjs";

onmessage = async ({data: {role, buffer, sdk}}) => {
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
    await loadEchoSources("python", (path, text) => {
      py.FS.writeFile(path, text);
    });
    py.globals.set("role", role);
    py.globals.set("core", await workerRustHost(sdk));
    py.runPython("import sys; sys.path.insert(0, '/app'); import browser_echo");
    if (sdk === "rust") py.runPython("import grpcdc; grpcdc.use_rust_control(host=core)");
    py.runPython("browser_echo.run(role)");
    postMessage({type: "done", lines: logs});
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
