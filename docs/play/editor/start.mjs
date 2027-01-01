// Serve just the files needed for the demo. No upload or signaling service.
import {connectMuxFiles} from "./connect-assets.generated.mjs";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
const files=new Set(["index.html","play.css","session.mjs","feature.mjs","session.proto",
  ...connectMuxFiles,"gen/session_pb.js","gen/session_grpc_dc.js"]);
const http=createServer(async(req,res)=>{
  const name=req.url.split("?")[0].slice(1)||"index.html";
  if(!files.has(name))return res.writeHead(404).end();
  const mime=name.endsWith("css")?"text/css":name.endsWith("html")?"text/html":
    name.endsWith("proto")?"text/plain":"text/javascript";
  try{
    const bytes=await readFile(new URL(name,import.meta.url));
    res.writeHead(200,{"Content-Type":mime+"; charset=utf-8"}).end(bytes);
  }catch{res.writeHead(404).end();}
});
http.listen(Number(process.env.PORT??8080),"127.0.0.1",()=>{
  console.log("Open http://127.0.0.1:"+http.address().port+"/");
});
