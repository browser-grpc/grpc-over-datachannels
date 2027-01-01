import { main } from "./java_gen/echo.js";
import { workerInterop, workerRustHost } from "./worker-mailbox.mjs";

onmessage = async ({data}) => {
  try {
    self.rpc = workerInterop(data, await workerRustHost(data.sdk));
    main([], result => {
      if (result instanceof Error) postMessage({type:"error", message:String(result)});
    });
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
