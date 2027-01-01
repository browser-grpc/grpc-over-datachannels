import test from "node:test";
import assert from "node:assert/strict";
import { createPluginRunner, RunnerUnavailable } from "../webapp/plugin-runner.mjs";

const job = {lang: "js", requestB64: "eA=="};
const encode = (s) => new TextEncoder().encode(s);
const decode = (b) => new TextDecoder().decode(b);

// A small in-process worker speaks the same framing protocol. Deliberately
// consume input slowly and fail if either side overwrites the other.
function fixture(t, actions, options = {}) {
  const states = [];
  const makeWorker = () => {
    const mode = actions[states.length] ?? "ok";
    const inCap = 32, outCap = 512, outBase = inCap + 2;
    const heap = new SharedArrayBuffer((inCap + outCap + 4) * 4);
    const cells = new Int32Array(heap);
    const state = { closed: 0, jobs: [], acks: 0 };
    states.push(state);
    const chunk = 128;
    let line = "", pending = "";
    function write(data) {
      for (const b of encode(data)) {
        const tail = cells[outBase + 1];
        assert.ok(tail - cells[outBase] < outCap);
        cells[outBase + 2 + tail % outCap] = b;
        cells[outBase + 1]++;
      }
    }
    function part() {
      write(pending.slice(0, chunk));
      pending = pending.slice(chunk);
    }
    function request(worker, text) {
      if (!text) {
        assert.ok(pending.length);
        state.acks++;
        return part();
      }
      assert.equal(pending.length, 0);
      const {jobs} = JSON.parse(text);
      assert.equal(jobs.length, 1);
      state.jobs.push(jobs[0]);
      if (mode === "idle") return;
      if (mode === "exit") return worker.onmessage({data: {type: "exit", code: 1}});
      if (mode === "overflow") return cells[outBase + 1] += outCap + 1;
      if (mode === "huge") return write("GRPCDC/1 js 67108865\n");
      if (mode === "wrong") return write("GRPCDC/1 scala 0\n");
      if (mode === "error") return write("GRPCDC-ERR js 9\nbad proto");
      pending = jobs[0].requestB64;
      write("GRPCDC/1 " + jobs[0].lang + " " + pending.length + "\n");
      part();
    }
    let tick;
    const worker = {
      postMessage({type}) {
        assert.equal(type, "init");
        this.onmessage({data: {type: "ready", heap, inBase: 0, inCap, outBase, outCap}});
        if (mode === "fs") return this.onmessage({data: {type: "fs-error", path: "file", error: "write failed"}});
        if (mode === "crash") return this.onerror({message: "storage unavailable"});
        if (mode === "partial") return write("GRPCDC-RUNNER");
        write("GRPCDC-RUNNER-READY " + chunk + "\n");
        tick = setInterval(() => {
          assert.ok(cells[1] - cells[0] <= inCap);
          for (let i = 0; i < 19 && cells[0] < cells[1]; ++i) {
            const byte = cells[2 + cells[0]++ % inCap];
            if (byte === 10) {
              request(this, line);
              line = "";
            } else line += String.fromCharCode(byte);
          }
        }, 1);
        t.after(() => clearInterval(tick));
      },
      terminate() { clearInterval(tick); state.closed++; },
    };
    return worker;
  };
  const generate = createPluginRunner(["js"], decode, {
    makeWorker, load: async () => ({}), bootMs: 2000, jobMs: 2000, ...options,
  });
  return {states, generate};
}

test("input and output cross many ring boundaries and the worker handles the next batch", async t => {
  const {states, generate} = fixture(t, ["ok"]);
  const big = "abcd".repeat(256);
  const first = generate([{...job, requestB64: big}, {lang: "go", requestB64: ""}]);
  await assert.rejects(generate([job]), /still running/);
  assert.deepEqual(await first, new Map([["js", big], ["go", ""]]));
  assert.equal((await generate([job])).get("js"), job.requestB64);
  assert.equal(states.length, 1);
  assert.equal(states[0].acks, 7);
  assert.equal(states[0].jobs.length, 3);
});

test("a cold boot timeout closes the worker but allows a new generation", async t => {
  const {states, generate} = fixture(t, ["partial", "ok"], {bootMs: 150});
  await assert.rejects(generate([job]), e => e instanceof RunnerUnavailable && /boot timed out/.test(e.message));
  assert.equal(states[0].closed, 1);
  assert.equal(states[0].jobs.length, 0);
  assert.equal((await generate([job])).get("js"), job.requestB64);
  assert.equal(states.length, 2);
});

for (const [mode, reason] of [
  ["fs", /write failed/],
  ["crash", /storage unavailable/],
]) {
  test("a failed boot is closed once and remembered for the page, " + mode, async t => {
    const {states, generate} = fixture(t, [mode], {bootMs: 80});
    for (let i = 0; i < 2; ++i) {
      await assert.rejects(generate([job]), e => e instanceof RunnerUnavailable && reason.test(e.message));
    }
    assert.equal(states.length, 1);
    assert.equal(states[0].closed, 1);
  });
}

for (const [mode, reason] of [
  ["exit", /exited/],
  ["idle", /generation timed out/],
  ["wrong", /unexpected plugin/],
  ["overflow", /ring overflow/],
  ["huge", /64 MiB/],
  ["error", /bad proto/],
]) {
  test("a failed request discards the worker and the next request succeeds, " + mode, async t => {
    const {states, generate} = fixture(t, [mode, "ok"], {jobMs: mode === "idle" ? 200 : 2000});
    await assert.rejects(generate([job]), e => !(e instanceof RunnerUnavailable) && reason.test(e.message));
    assert.equal(states[0].closed, 1);
    assert.equal((await generate([job])).get("js"), job.requestB64);
    assert.equal(states.length, 2);
  });
}
