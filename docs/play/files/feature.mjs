import {Chunk, Receipt} from "./gen/session_pb.js";

const limit=1024*1024;
const hash=async data=>new Uint8Array(await crypto.subtle.digest("SHA-256",data));
export function mount(view, role, client, notify) {
  view.innerHTML='<input type="file" aria-label="Choose a file"><button>Send file</button><progress max="1" value="0"></progress><a hidden>Download</a>';
  const [input,send,progress,save]=view.children;
  send.onclick=async()=>{
    const file=input.files[0];
    if(!file || file.size>limit) return notify("Choose a file up to 1 MiB.");
    send.disabled=true;
    try {
      const data=new Uint8Array(await file.arrayBuffer());
      const digest=await hash(data);
      async function* chunks() {
        for(let offset=0;offset<Math.max(1,data.length);offset+=8192) {
          const part=data.subarray(offset,offset+8192);
          yield new Chunk({name:file.name,size:data.length,offset,data:part});
          progress.value=(offset+part.length)/Math.max(1,data.length);
        }
      }
      const receipt=await client().upload(chunks(),{timeout:30000});
      if(receipt.received!==data.length || receipt.digest.length!==digest.length ||
         digest.some((b,i)=>b!==receipt.digest[i])) throw Error("Receipt mismatch");
      progress.value=1;
      notify("Verified "+receipt.received+" bytes");
    } catch(error){ notify(error.message); }
    finally {send.disabled=false;}
  };
  return {async upload(chunks) {
    let data, name, received=0;
    for await (const part of chunks) {
      if(!data) {
        if(part.size>limit) throw Error("File too large");
        data=new Uint8Array(part.size);
        name=part.name;
      }
      if(part.offset!==received || part.size!==data.length || part.name!==name ||
        part.data.length>8192 || received+part.data.length>data.length) throw Error("Bad chunk");
      data.set(part.data,received);
      received+=part.data.length;
    }
    if(!data || received!==data.length)throw Error("Incomplete file");
    const digest=await hash(data);
    if(!save.hidden) URL.revokeObjectURL(save.href);
    save.href=URL.createObjectURL(new Blob([data],{type:"application/octet-stream"}));
    save.download=name.replace(/[^a-z0-9._-]/gi,"_").slice(0,120)||"file.bin";
    save.textContent="Save "+save.download;
    save.hidden=false;
    notify("Received "+received+" bytes");
    return new Receipt({received,digest});
  }};
}
