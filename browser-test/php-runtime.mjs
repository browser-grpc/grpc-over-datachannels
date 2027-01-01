// The worker and Node corpus run the same php-wasm package and CLI.
import {init} from "./node_modules/@php-wasm/web-8-4/asyncify/php_8_4.js";

export async function loadPhp(host, options, runtime = "WORKER") {
  let php;
  await new Promise((resolve, reject) => {
    php = init(runtime, {
      ENV:{}, noInitialRun:true, locateFile:path => path, ...options,
      onRuntimeInitialized:resolve, onAbort:reject,
      onMessage:host ? async input => host.invoke(...JSON.parse(input)) : undefined,
    });
  });
  return php;
}

export async function runPhp(php, ...args) {
  for (const arg of ["php", "-n", ...args]) {
    php.ccall("wasm_add_cli_arg", null, ["string"], [arg]);
  }
  try {
    const status = await php.ccall("run_cli", "number", [], [], {async:true});
    if (status) throw Error("PHP CLI returned " + status);
  } catch (exit) {
    if (exit.status !== 0) throw exit;
  }
}
