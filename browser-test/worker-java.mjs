import { main } from "./java_gen/echo.js";
import { workerInterop } from "./worker-mailbox.mjs";

onmessage = ({data}) => {
  try {
    self.rpc = workerInterop(data);
    main([], result => {
      if (result instanceof Error) postMessage({type:"error", message:String(result)});
    });
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
