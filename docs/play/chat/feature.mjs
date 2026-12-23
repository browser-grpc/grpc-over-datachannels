import {Note, Receipt} from "./gen/session_pb.js";

export function mount(view, role, client, notify) {
  view.innerHTML='<ol aria-live="polite"></ol><form><input aria-label="Message" placeholder="Write a message" maxlength="500" required><button>Send</button></form>';
  const [list,form] = view.children;
  function append(message,own) {
    const line=document.createElement("li");
    line.textContent=message;
    if (own) line.className="own";
    list.append(line);
    if(list.children.length>100) list.firstElementChild.remove();
    list.scrollTop=list.scrollHeight;
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    const [input,button]=form.elements;
    const text=input.value.trim();
    if(!text || button.disabled) return;
    button.disabled=true;
    try {
      const reply=await client().post(new Note({text}),{timeout:5000});
      if (!reply.delivered) throw Error("Peer declined the message");
      append(text,true);
      if(input.value.trim()===text)input.value="";
      notify("Delivered");
    } catch(error){ notify(error.message); }
    finally { button.disabled=false; }
  };
  return {post({text}) {
    if(!text.trim() || text.length>500) return new Receipt({delivered:false});
    append(text,false);
    return new Receipt({delivered:true});
  }};
}
