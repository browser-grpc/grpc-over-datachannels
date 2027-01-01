import { dotnet } from "./csharp_gen/_framework/dotnet.js";
import { workerInterop, workerRustHost } from "./worker-mailbox.mjs";

onmessage = async ({data}) => {
  try {
    const runtime = await dotnet.create();
    runtime.setModuleImports("rpc", workerInterop(data, await workerRustHost(data.sdk)));
    await runtime.runMain(runtime.getConfig().mainAssemblyName, []);
  } catch (error) { postMessage({type:"error", message:String(error)}); }
};
