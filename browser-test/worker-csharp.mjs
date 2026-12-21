import { dotnet } from "./csharp_gen/_framework/dotnet.js";
import { workerInterop } from "./worker-mailbox.mjs";

onmessage = async ({data}) => {
  try {
    const runtime = await dotnet.create();
    runtime.setModuleImports("rpc", workerInterop(data));
    await runtime.runMain(runtime.getConfig().mainAssemblyName, []);
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
