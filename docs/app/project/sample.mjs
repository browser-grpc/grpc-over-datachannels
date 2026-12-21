// A schema-aware default for editable response handlers. Keep only compatible
// fields. For a client stream, the last request supplies matching fields.
export async function* respond(requests,ctx,fixture,fields,kind) {
  const project=input=>{
    const out=structuredClone(fixture);
    if (out && typeof out==="object" && !Array.isArray(out)) {
      for (const key of fields) if (input && Object.hasOwn(input,key)) out[key]=input[key];
    }
    return out;
  };
  let last;
  for await (const item of requests) {
    ctx.signal?.throwIfAborted();
    if (kind==="bidi_streaming") yield project(item);
    else last=item;
  }
  if (kind!=="bidi_streaming") {
    yield project(last);
    if (kind==="server_streaming") yield project(last);
  }
}
