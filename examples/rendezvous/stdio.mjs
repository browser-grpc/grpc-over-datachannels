import {spawn,execSync} from "node:child_process";
import {Duplex} from "node:stream";
import {fileURLToPath} from "node:url";
import {StreamDataChannel} from "../../js/src/stdio.js";
import {servers} from "./servers.mjs";

const cwd=fileURLToPath(new URL("../..",import.meta.url));
export function nativeServer(language,build=false) {
  if(!Object.hasOwn(servers,language)) throw Error("Unknown DIRECT_LANGUAGE");
  const config=servers[language];
  if(build && config.build) execSync(config.build,{cwd,stdio:"inherit"});
  const children=new Set();
  return {
    close(){for(const child of children) child.kill();},
    serve(dc) {
      if(children.size>=4) return dc.close();
      const [file,...args]=config.server;
      const child=spawn(file,args,{cwd,stdio:["pipe","pipe","inherit"]});
      children.add(child);
      const stream=Duplex.from({readable:child.stdout,writable:child.stdin});
      const ipc=new StreamDataChannel(stream);
      const stop=()=>{child.kill();dc.close();};
      child.on("error",stop);
      child.once("close",()=>{children.delete(child);dc.close();});
      dc.addEventListener("close",()=>child.kill());
      ipc.addEventListener("error",stop);
      ipc.addEventListener("message",e=>{
        if(dc.readyState==="open") dc.send(e.data);
      });
      dc.addEventListener("message",e=>{
        if(stream.writableLength>2**20) return stop();
        if(stream.writable) ipc.send(e.data);
      });
    },
  };
}
