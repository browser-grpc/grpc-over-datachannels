import {hmac} from "@noble/hashes/hmac";
import {sha256} from "@noble/hashes/sha256";
import QRCode from "qrcode";
import {answerCode} from "./reply.mjs";
import jsQR from "jsqr";
import {decodeInvite} from "./invite.mjs";
import {mappings,portAdvice} from "./port-check.mjs";
import {connectInvite,watchLink} from "./direct-link.mjs";

export function mountInvitation({opened,closed=()=>{},checkEcho=false,handoff=false,stun=DIRECT_STUN_URL}) {
  const el=id=>document.getElementById(id);
  let busy=false,dialId=0;
  el("handoff").onclick=()=>{
    if(!handoff || busy) return;
    const code=el("code").value.trim();
    try {decodeInvite(code);}
    catch {review();return;}
    stopScan();
    if(window.confirm("Send this private invitation to the installed RPC app?")) {
      window.location.assign(code);
    }
  };
  el("useTurn").onchange=()=>{el("turnRow").hidden=!el("useTurn").checked;};
  const check=el("comparePorts");
  check.onclick=async()=>{
    if(check.disabled) return;
    check.disabled=true;
    el("portAdvice").textContent="Checking UDP ports…";
    el("returnWarning").hidden=true;
    try {
      const info=await mappings();
      const advice=portAdvice(info);
      el("portAdvice").textContent=advice;
      if(info.ports>1 || info.addresses>1) {
        if(handoff) el("portAdvice").textContent+=" The mobile app can retry with one UDP socket. Some NATs still change the port.";
        el("returnWarning").textContent=advice;
        el("returnWarning").hidden=false;
      }
    } catch {el("portAdvice").textContent="Could not compare UDP ports.";}
    finally {check.disabled=false;}
  };
  function review() {
    el("handoffPanel").hidden=true;
    el("dial").disabled=true;
    el("details").textContent="";
    el("result").textContent="";
    if(!el("code").value.trim()) return;
    try {
      const {descriptor:d,expires,ipv6}=decodeInvite(el("code").value);
      el("details").textContent=(ipv6?"["+ipv6.host+"]:"+ipv6.port+" → ":"")+d.host+":"+d.port+" · UDP · expires "+new Date(expires*1000).toLocaleTimeString()+
        "\nSHA-256 "+d.fingerprint;
      el("two").disabled=d.host.includes(":");
      if(el("two").disabled) el("two").checked=false;
      el("handoffPanel").hidden=!handoff;
      el("dial").disabled=busy;
    } catch(e) {el("result").textContent=e.message;}
  }
  let stream,frameTimer,scanGeneration=0;
  function stopScan() {
    scanGeneration++;
    clearInterval(frameTimer);
    stream?.getTracks().forEach(track=>track.stop());
    stream=null;
    el("camera").srcObject=null;
    el("camera").hidden=true;
    el("scan").textContent="Scan QR";
  }
  el("scan").onclick=async()=>{
    if(stream) return stopScan();
    const generation=++scanGeneration;
    el("cameraStatus").textContent="";
    try {
      const media=await navigator.mediaDevices.getUserMedia({video:{facingMode:"environment"},audio:false});
      if(scanGeneration!==generation) {media.getTracks().forEach(t=>t.stop());return;}
      stream=media;
      const video=el("camera"),canvas=document.createElement("canvas");
      video.hidden=false;
      el("scan").textContent="Stop camera";
      video.srcObject=media;
      await video.play();
      if(generation!==scanGeneration) return;
      const ctx=canvas.getContext("2d",{willReadFrequently:true});
      frameTimer=setInterval(()=>{
        if(!video.videoWidth) return;
        const factor=Math.min(1,960/video.videoWidth);
        canvas.width=Math.round(video.videoWidth*factor);
        canvas.height=Math.round(video.videoHeight*factor);
        ctx.drawImage(video,0,0,canvas.width,canvas.height);
        const code=jsQR(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
        if(!code) return;
        stopScan();
        el("code").value=code.data;
        review();
      },200);
    } catch {
      stopScan();
      el("cameraStatus").textContent="Camera unavailable. Choose a saved QR image instead.";
    }
  };
  document.addEventListener("visibilitychange",()=>{if(document.hidden) stopScan();});
  window.addEventListener("pagehide",stopScan);

  async function showReply(invite,candidate,id) {
    // Safari automation loads an offline document without SubtleCrypto.
    const code=await answerCode(invite,candidate.address,candidate.port,(key,msg)=>hmac(sha256,key,msg));
    if(id!==dialId) return;
    await QRCode.toCanvas(el("returnQR"),code,{width:320});
    if(id!==dialId) return;
    el("sms").href="sms:?body="+encodeURIComponent(code);
    el("download").href=el("returnQR").toDataURL();
    el("reply").textContent=code;
    el("share").hidden=!navigator.share;
    el("share").onclick=()=>navigator.share({text:code}).catch(()=>{});
    el("response").hidden=false;
  }

  el("code").oninput=review;
  el("photo").onchange=async()=>{
    const file=el("photo").files[0];
    if(!file) return;
    el("code").value="";
    review();
    const url=URL.createObjectURL(file);
    try {
      const image=new Image();
      image.src=url;
      await image.decode();
      const scale=Math.min(1,1600/Math.max(image.width,image.height));
      const c=document.createElement("canvas");
      c.width=Math.round(image.width*scale);
      c.height=Math.round(image.height*scale);
      const ctx=c.getContext("2d");
      ctx.drawImage(image,0,0,c.width,c.height);
      const qr=jsQR(ctx.getImageData(0,0,c.width,c.height).data,c.width,c.height);
      if(!qr) throw Error();
      el("code").value=qr.data;
      review();
    } catch {el("result").textContent="No readable QR code. Try the original image or paste the text.";}
    finally {URL.revokeObjectURL(url);el("photo").value="";}
  };

  function hideReply() {
    dialId++;
    el("response").hidden=true;
    el("reply").textContent="";
    el("sms").removeAttribute("href");
    el("download").removeAttribute("href");
    el("share").onclick=null;
    el("returnQR").width=0;
  }

  el("dial").onclick=async()=>{
    if(busy) return;
    stopScan();
    busy=true;
    const control=new AbortController(),{signal}=control;
    const text=el("code").value;
    const keep=el("keep").checked;
    const fields=["useTurn","turnJson","handoff","dial","code","photo","scan","two","seconds","retries","keep"];
    for(const id of fields) el(id).disabled=true;
    el("cancel").hidden=false;
    el("cancel").onclick=()=>control.abort();
    let link,timer,countdown,expiry,detach,relayAttempted=false;
    try {
      const {expires}=decodeInvite(text);
      let turn=[];
      if(el("useTurn").checked) {
        try {
          turn=JSON.parse(el("turnJson").value);
          if(!Array.isArray(turn)||!turn.length) throw Error();
        } catch {throw Error("Invalid TURN settings");}
      }
      expiry=setTimeout(()=>control.abort(),expires*1000-Date.now());
      do {
        link=await connectInvite(text,{
          signal,turn,two:el("two").checked,stun,
          seconds:el("seconds").valueAsNumber,retries:el("retries").valueAsNumber,
          onAttempt(attempt,ms,route) {
            if(route==="TURN") relayAttempted=true;
            hideReply();
            el("result").textContent="Connecting via "+route+" · attempt "+(attempt+1);
            const end=Date.now()+ms;
            clearInterval(countdown);
            countdown=setInterval(()=>{el("remaining").textContent=Math.max(0,Math.ceil((end-Date.now())/1000))+"s";},500);
          },
          onCandidate(invite,c) {
            const id=dialId;
            showReply(invite,c,id).catch(()=>{if(id===dialId) el("result").textContent="Return code unavailable in this browser context.";});
          }
        });
        hideReply();
        clearInterval(countdown);

        const aborted=()=>link?.close();
        signal.addEventListener("abort",aborted,{once:true});
        await Promise.race([opened(link.dataChannel),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("RPC timeout")),20000);})]);
        clearTimeout(timer);
        el("result").textContent=(link.route==="TURN"?"TURN relay connected · ":"Direct UDP connected · ")+(checkEcho?"4 RPC modes passed · ":"")+link.setupMs+" ms setup";
        if((keep || !checkEcho) && !signal.aborted) {
          await new Promise(resolve=>{
            const unwatch=watchLink(link,resolve);
            signal.addEventListener("abort",resolve,{once:true});
            detach=()=>{unwatch();signal.removeEventListener("abort",resolve);};
          });
          detach();
        }
        closed();
        signal.removeEventListener("abort",aborted);
        link.close();
        link=null;
      } while(keep && !signal.aborted);
    } catch(e) {
      el("result").textContent=link?"RPC check failed.":e.message.includes("TURN settings")?"Check the TURN iceServers JSON.":relayAttempted?"Direct and TURN setup failed.":"Direct connection failed. Check the invite, server and UDP mapping. No relay was used.";
    } finally {
      clearTimeout(timer);
      clearTimeout(expiry);
      clearInterval(countdown);
      detach?.();
      if(link) closed();
      hideReply();
      link?.close();
      busy=false;
      if(signal.aborted) el("result").textContent="Stopped";
      el("cancel").hidden=true;
      el("cancel").onclick=null;
      for(const id of fields) el(id).disabled=false;
      try {
        el("two").disabled=decodeInvite(text).descriptor.host.includes(":");
      } catch {el("handoffPanel").hidden=true;el("dial").disabled=true;el("result").textContent="Invite expired. Ask for a fresh message.";}
    }
  };
}
