// Blocking reads belong to the worker. The browser thread never blocks.
// State word 0 = writable, 1 = one complete message, 2 = closed.
const capacity = 256 * 1024;
export function workerMailbox(buffer) {
  const state = new Int32Array(buffer, 0, 2);
  const payload = new Uint8Array(buffer, 8);
  return {
    send(bytes) { postMessage({type: "send", bytes}); },
    ready() { postMessage({type: "ready"}); },
    receive(timeoutMs) {
      const end = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      while (Atomics.load(state, 0) === 0) {
        const left = end - performance.now();
        if (left <= 0) return null;
        Atomics.wait(state, 0, 0, left);
      }
      if (Atomics.load(state, 0) === 2) return false;
      const data = payload.slice(0, state[1]);
      Atomics.compareExchange(state, 0, 1, 0);
      postMessage({type: "drain"});
      return data;
    },
  };
}

export async function runWorker(dc, workerPath, role) {
  if (!crossOriginIsolated) throw Error("worker RPC needs cross-origin isolation");
  if (dc.readyState !== "open") await new Promise(resolve => dc.addEventListener("open", resolve, {once:true}));
  dc.binaryType = "arraybuffer";
  const worker = new Worker(workerPath, {type:"module"});
  const buffer = new SharedArrayBuffer(8 + capacity);
  const state = new Int32Array(buffer, 0, 2);
  const payload = new Uint8Array(buffer, 8);
  const queue = [];
  function drain() {
    if (queue.length && Atomics.load(state, 0) === 0) {
      const bytes = queue.shift();
      payload.set(bytes);
      state[1] = bytes.length;
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
    }
  }
  return new Promise((resolve, reject) => {
    function fail(message) {
      console.error(message);
      reject(Error(message));
      dc.close();
      worker.terminate();
    }
    dc.addEventListener("message", event => {
      const bytes = new Uint8Array(event.data);
      if (bytes.length > capacity || queue.length >= 64) return fail("worker mailbox full");
      queue.push(bytes);
      drain();
    });
    dc.addEventListener("close", () => {
      Atomics.store(state, 0, 2);
      Atomics.notify(state, 0);
      reject(Error("channel closed"));
      worker.terminate();
    }, {once:true});
    worker.onerror = event => fail(event.message);
    worker.onmessage = ({data}) => {
      if (data.type === "drain") drain();
      if (data.type === "ready" && role === "server") resolve();
      if (data.type === "send" && dc.readyState === "open") dc.send(data.bytes);
      if (data.type === "error") fail(data.message);
      if (data.type === "done") {
        resolve({lines:data.lines});
        worker.terminate();
      }
    };
    worker.postMessage({role, buffer});
  });
}

// String-only interop for generated runtimes targeting a worker.
export function workerInterop({role, buffer}) {
  const host = workerMailbox(buffer);
  return {
    isServer: () => role === "server",
    ready: host.ready,
    sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    done: text => postMessage({type:"done", lines:text.trim().split(/\r?\n/)}),
    send: str => host.send(Uint8Array.from(atob(str), c => c.charCodeAt(0))),
    receive(timeout) {
      const data = host.receive(timeout);
      if (data === null) return "timeout";
      if (data === false) return "closed";
      let str = "";
      for (let i = 0; i < data.length; i += 8192) {
        str += String.fromCharCode(...data.subarray(i, i + 8192));
      }
      return btoa(str);
    },
  };
}
