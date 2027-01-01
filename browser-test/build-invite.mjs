import {loopbackCases} from "./invite-gate.mjs";
import {fileURLToPath,pathToFileURL} from "node:url";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";

export async function buildClient(out,stun="stun:stun.l.google.com:19302",entry=new URL("../examples/rendezvous/invite-client.mjs",import.meta.url)) {
  if(!/^stun:[a-z0-9.-]+:\d{1,5}$/i.test(stun)) throw Error("Expected a STUN address");
  // The Mac consumes prebuilt HTML from the CI host and needs no bundler.
  const {build}=await import("esbuild");
  const source=await build({entryPoints:[fileURLToPath(entry)],
    // The script is inlined into the invitation page, including any
    // Wasm glue in test-only entries. The document is its module base.
    define:{DIRECT_STUN_URL:JSON.stringify(stun),"import.meta.url":"document.baseURI"},
    nodePaths:[fileURLToPath(new URL("../examples/mesh/node_modules",import.meta.url))],
    loader:{".wasm":"binary",".bin":"binary"},
    write:false,bundle:true,minify:true,format:"iife",legalComments:"inline"});
  mkdirSync(out,{recursive:true});
  const path=join(out,"client.html");
  const license=["jsqr/LICENSE","qrcode/license","@noble/hashes/LICENSE"].map(path=>
    readFileSync(new URL("../examples/mesh/node_modules/"+path,import.meta.url),"utf8")).join("\n");
  writeFileSync(path,`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; base-uri 'none'; form-action 'none'">
<title>grpc-dc · Direct Echo</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f6f4;color:#113237;font:17px/1.5 system-ui}
main{margin:6vh auto;max-width:34rem;padding:22px}small{color:#006656;font-weight:700;letter-spacing:2px}
h1{margin:.3em 0;line-height:1.15}textarea,button,label{display:block;width:100%;font:inherit;border:1px solid #98afac;border-radius:10px;padding:12px;margin:16px 0;background:white}
textarea{font:15px/1.45 monospace;resize:vertical}label,button{text-align:center;font-weight:600;cursor:pointer}
label:focus-within{outline:2px solid #006656}input[type=file]{position:absolute;width:1px;opacity:0}button{background:#006656;color:white;border:none}
button:disabled{opacity:.45;cursor:default}pre{font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}output{font-weight:600}
video,canvas{width:100%;max-width:320px;margin:auto;display:block}[hidden]{display:none}
a{color:#006656}#response{padding:14px;background:white;border-radius:12px;overflow-wrap:anywhere}
#scan{color:#006656;background:white;border-color:#98afac}.choices{display:flex;gap:10px}.choices>*{margin:0;flex:1}
details{margin-top:16px}summary{cursor:pointer}#two{width:18px;height:18px}
</style><main><small>GRPC-DC / DIRECT UDP</small><h1>Connect to Echo</h1>
${readFileSync(new URL("../examples/rendezvous/invite-controls.html",import.meta.url),"utf8").replace("{{stun}}",stun.slice(5))}
</main><!-- Third-party licenses
${license}
--><script>${source.outputFiles[0].text.replaceAll("</script","<\\/script")}</script></html>`);
  return path;
}
export function safariBundle(out,scenario,{prepare=false,prebuilt=false}={}) {
  const entries={direct:null,nat:"./safari-fault.mjs",connect:"./safari-connect.mjs","connect-dcs1":"./safari-dcs1.mjs"};
  if(!Object.hasOwn(entries,scenario)) throw Error("Unknown Safari fixture");
  const file=entries[scenario];
  const dir=join("loopback-pages",scenario);
  if(prebuilt) return join(dir,"client.html");
  return buildClient(prepare?dir:out,prepare?"stun:localhost:3478":undefined,file?new URL(file,import.meta.url):undefined);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv[2]==="--safari-loopback") {
    for(const name of loopbackCases) await safariBundle(null,name,{prepare:true});
  } else console.log(await buildClient(".local-ci/direct"));
}
