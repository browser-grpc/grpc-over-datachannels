import {Edit, Revision} from "./gen/session_pb.js";

export function mount(view,role,client,notify) {
  view.innerHTML='<textarea aria-label="Shared note" maxlength="4096" placeholder="Draft a shared note"></textarea><button>Publish</button><button class="plain">Load shared text</button><pre></pre>';
  const [draft,publish,reset,shared]=view.children;
  let version=0,text="",dirty=false,base=0,pending=false;
  const show=()=>shared.textContent="Revision "+version+"\n"+text;
  function load() {
    draft.value=text;
    base=version;
    dirty=false;
    notify("Up to date");
  }
  show();
  reset.onclick=load;
  draft.oninput=()=>{dirty=draft.value!==text;notify(dirty?"Draft":"Up to date");};
  publish.onclick=async()=>{
    if(pending || !dirty) return;
    if(base!==version) return notify("Conflict · copy your draft before loading the shared text.");
    pending=publish.disabled=reset.disabled=draft.disabled=true;
    try {
      const reply=await client().publish(new Edit({text:draft.value,base}),{timeout:5000});
      version=reply.version;
      text=reply.text;
      show();
      if(reply.accepted) load();
      else notify("Conflict · draft preserved. Review the shared revision.");
    } catch(error) { notify(error.message); }
    finally {pending=publish.disabled=reset.disabled=draft.disabled=false;}
  };
  return {publish(edit) {
    const accepted=!pending && edit.base===version && edit.text.length<=4096;
    if(accepted) {
      version++;
      text=edit.text;
      show();
      if(!dirty) load();
      else notify("New revision · your draft is preserved.");
    }
    return new Revision({accepted,version,text});
  }};
}
