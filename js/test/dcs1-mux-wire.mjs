// Independent assertions on serialized Connect mux frames. Never record
// metadata values or message bytes in test reports.
import assert from "node:assert/strict";

export function checkedDcs1Mux(frames, schema, {server=false, counts}={}) {
  function check(data, request) {
    assert.ok(data.length >= 9, "short Connect envelope");
    const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(5);
    assert.equal(length, data.byteLength-9, "Connect envelope length");
    const flag = data[4];
    if (request && flag === 6) {
      const header = JSON.parse(new TextDecoder().decode(data.subarray(9)));
      assert.deepEqual(header["dc-codec"], [schema.marker(header[":path"])]);
      if (counts) ++counts.headers;
    }
    if (flag === 0) {
      assert.ok(Buffer.from(data.subarray(9,13)).equals(Buffer.from("DCS1")), "missing DCS1 message");
      if (counts) ++counts[request ? "requests" : "responses"];
    } else {
      assert.ok([2,6,7].includes(flag), "unexpected Connect mux flags");
    }
    return data;
  }
  return {
    send: data => frames.send(check(data,!server)),
    onMessage: fn => frames.onMessage(data => fn(check(data,server))),
    onClose: frames.onClose && (fn => frames.onClose(fn)),
    close: () => frames.close?.(),
  };
}
