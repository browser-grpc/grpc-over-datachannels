// A successful Response is single-use. Cache verified bytes and give each
// caller a fresh body. Failed or incomplete requests never enter the cache.
const cache = new Map();
const pending = new Map();
const limit = 32 * 1024 * 1024;
let size = 0;
let catalog;

async function digest(bytes) {
  if (!globalThis.crypto?.subtle) {
    const {sha256} = await import("./assets/sha256.js");
    return sha256(bytes);
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
    b => b.toString(16).padStart(2,"0")).join("");
}

async function fetchBytes(name, expected) {
  const url = new URL(name, import.meta.url);
  for (let attempt=0; attempt<3; attempt++) {
    if (attempt) await new Promise(r=>setTimeout(r,200*2**(attempt-1)));
    let retry = true;
    const abort = new AbortController();
    const timer = setTimeout(()=>abort.abort(),30000);
    try {
      const response = await fetch(url,{signal:abort.signal,cache:attempt?"reload":expected?"default":"no-cache"});
      if (!response.ok) {
        retry = response.status === 408 || response.status >= 500;
        throw Error("HTTP " + response.status);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (expected && await digest(bytes) !== expected) throw Error("checksum mismatch");
      return bytes;
    } catch (err) {
      if (!retry || attempt === 2) throw Error(name+" ("+err.message+"). Reload the generator and retry.");
    } finally {
      clearTimeout(timer);
    }
  }
}

async function manifest() {
  const data = await fetchBytes("assets/downloads.json");
  return JSON.parse(new TextDecoder().decode(data));
}

async function load(name) {
  catalog ??= manifest().catch(error=>{ catalog=undefined; throw error; });
  const hash = (await catalog)[name];
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Missing checksum for "+name);
  const data = await fetchBytes(name,hash);
  if (data.byteLength <= limit) {
    while (size+data.byteLength > limit) {
      const oldest = cache.keys().next().value;
      size -= cache.get(oldest).byteLength;
      cache.delete(oldest);
    }
    cache.set(name,data);
    size += data.byteLength;
  }
  return data;
}

export async function asset(name) {
  const hit = cache.get(name);
  if (hit) return new Response(hit);
  if (!pending.has(name)) pending.set(name, load(name).finally(()=>pending.delete(name)));
  return new Response(await pending.get(name));
}
