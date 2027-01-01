// The Racket worker uses two shared rings of int32 cells, one byte per
// cell. Index 0 is the consumer counter and index 1 the producer counter.
// Only one request can be outstanding. The worker waits for an ACK between
// response chunks, so a suspended tab cannot lose output to ring wrap.
const enc = new TextEncoder();
const dec = new TextDecoder();
const pause = () => new Promise((resolve) => setTimeout(resolve, 4));
const MAX_BATCH = 64 * 1024 * 1024;

export class RunnerUnavailable extends Error {}

class Ring {
  constructor(heap, base, capacity) {
    if (!Number.isInteger(base) || base < 0 || !Number.isInteger(capacity) ||
        capacity <= 0 || base + 2 + capacity > heap.length) throw new Error("invalid plugin ring");
    this.heap = heap;
    this.base = base;
    this.capacity = capacity;
  }

  // Producer and consumer counters can differ by at most one ring.
  #transfer(bytes, pos, writing) {
    const {heap, base, capacity} = this;
    const head = Atomics.load(heap, base);
    const tail = Atomics.load(heap, base + 1);
    const used = tail - head;
    if (head < 0 || used < 0 || used > capacity) throw new Error("plugin ring overflow");
    const count = Math.min(bytes.length - pos, writing ? capacity - used : used);
    if (!count) return 0;
    let cursor = writing ? tail : head;
    if (cursor + count > 0x7fffffff) throw new Error("plugin session counter exhausted");
    for (let i = 0; i < count; ++i) {
      const index = base + 2 + (cursor++ % capacity);
      if (writing) heap[index] = bytes[pos + i];
      else bytes[pos + i] = heap[index];
    }
    const counter = writing ? base + 1 : base;
    Atomics.store(heap, counter, cursor);
    Atomics.notify(heap, counter);
    return count;
  }

  async transfer(bytes, writing, signal) {
    let pos = 0;
    while (pos < bytes.length) {
      signal.throwIfAborted();
      const n = this.#transfer(bytes, pos, writing);
      if (!n) await pause();
      pos += n;
    }
  }

  async line(signal) {
    const byte = new Uint8Array(1);
    let line = "";
    while (line.length < 256) {
      await this.transfer(byte, false, signal);
      if (byte[0] === 10) return line;
      line += String.fromCharCode(byte[0]);
    }
    throw new Error("plugin header too long");
  }
}

async function loadFiles(languages, signal) {
  const [host, packed] = await Promise.all([
    fetch("assets/racket/runner.rkt", {signal}),
    fetch("assets/plugins/bundle.json", {signal}),
  ]);
  if (!host.ok || !packed.ok) throw new Error("missing Racket runner assets");
  const files = {"/tmp/main.rkt": await host.text()};
  const {chunks, plugins} = await packed.json();
  for (const lang of languages) {
    files["/tmp/plugins/" + lang + ".rkt"] = plugins[lang].map(id => {
      if (typeof chunks[id] !== "string") throw new Error("missing plugin fragment for " + lang);
      return chunks[id];
    }).join("");
  }
  return files;
}

class Runtime {
  controller = new AbortController();
  signal = this.controller.signal;

  close(error) {
    this.controller.abort(error);
    if (this.worker) {
      this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }

  async start(files, makeWorker) {
    this.signal.throwIfAborted();
    const worker = this.worker = makeWorker();
    worker.onerror = worker.onmessageerror = (event) => {
      event.preventDefault?.();
      this.close(new Error(event.message || "Racket worker failed"));
    };
    worker.onmessage = ({data: msg}) => {
      try {
        if (msg.type === "ready") {
          if (this.output) throw new Error("duplicate plugin rings");
          const heap = new Int32Array(msg.heap);
          this.input = new Ring(heap, msg.inBase, msg.inCap);
          this.output = new Ring(heap, msg.outBase, msg.outCap);
        } else if (msg.type === "fs-error") {
          throw new Error("runner fs error at " + msg.path + ": " + msg.error);
        } else if (msg.type === "exit") {
          throw new Error("Racket runtime exited (code " + msg.code + ")");
        }
      } catch (error) {
        this.close(error);
      }
    };
    worker.postMessage({type: "init", argv: ["-u", "/tmp/main.rkt"], files});
    while (!this.output) {
      this.signal.throwIfAborted();
      await pause();
    }
    const ready = await this.output.line(this.signal);
    const match = /^GRPCDC-RUNNER-READY (\d+)$/.exec(ready);
    this.chunk = Number(match?.[1]);
    if (!Number.isSafeInteger(this.chunk) || this.chunk <= 0 || this.chunk + 256 > this.output.capacity) {
      throw new Error("invalid Racket runner handshake");
    }
  }

  async request(job, remaining) {
    const request = enc.encode(JSON.stringify({jobs: [job]}) + "\n");
    if (request.length > MAX_BATCH) throw new Error("plugin request exceeds 64 MiB");
    await this.input.transfer(request, true, this.signal);
    const line = await this.output.line(this.signal);
    const match = /^GRPCDC(\/1|-ERR) (\S+) (\d+)$/.exec(line);
    if (!match || match[2] !== job.lang) throw new Error("unexpected plugin response for " + job.lang);
    const length = Number(match[3]);
    if (length > remaining) throw new Error("generated output exceeds 64 MiB");
    const body = new Uint8Array(length);
    for (let pos = 0; pos < length; pos += this.chunk) {
      if (pos) await this.input.transfer(enc.encode("\n"), true, this.signal);
      await this.output.transfer(body.subarray(pos, pos + this.chunk), false, this.signal);
    }
    if (match[1] === "-ERR") throw new Error(job.lang + ": " + dec.decode(body));
    return body;
  }
}

// A cold boot loads the plugin archive and compiles the Racket runtime.
// Cache broken installations for this page. A timeout can also mean that
// the browser suspended the tab, so allow the next click to try again.
// Discard the worker and any partial frames before retrying.
export function createPluginRunner(languages, parse, {
  bootMs = 90000, jobMs = 120000, load = loadFiles,
  makeWorker = () => new Worker("assets/racket/shell-worker.js"),
} = {}) {
  let runtime, unavailable, busy = false;
  return async function generate(jobs) {
    if (busy) throw new Error("Another plugin request is still running");
    if (unavailable) throw unavailable;
    if (typeof SharedArrayBuffer === "undefined") throw new RunnerUnavailable("SharedArrayBuffer unavailable");
    busy = true;
    let timer;
    try {
      if (!runtime || runtime.signal.aborted) {
        runtime = new Runtime();
        const timeout = new RunnerUnavailable("Racket boot timed out. Try generating again.");
        timer = setTimeout(() => runtime.close(timeout), bootMs);
        try {
          await runtime.start(await load(languages, runtime.signal), makeWorker);
        } catch (error) {
          if (runtime.signal.reason === timeout) throw timeout;
          unavailable = new RunnerUnavailable(error.message);
          throw unavailable;
        }
        clearTimeout(timer);
      }
      const results = new Map();
      let remaining = MAX_BATCH;
      for (const job of jobs) {
        timer = setTimeout(() => runtime.close(new Error(job.lang + " generation timed out")), jobMs);
        const body = await runtime.request(job, remaining);
        clearTimeout(timer);
        remaining -= body.length;
        results.set(job.lang, parse(body));
      }
      return results;
    } catch (error) {
      runtime?.close(error);
      runtime = null;
      throw error;
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  };
}
