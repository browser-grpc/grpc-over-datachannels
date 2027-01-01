import assert from "node:assert/strict";
import {test} from "node:test";
import {channel} from "node:diagnostics_channel";
import {EventEmitter} from "node:events";
import {bootstrapRetry, finishTrial, runBrowserWorkers, trialFixtures, trialPage, withFrameRelay} from "./connect-pages.mjs";
import {ENGINES, launchBrowser} from "./harness.mjs";
import {endpoints, nativePeer, runPair} from "../js/test/connect-native.mjs";
import {encodeFrame, FrameType, HEADER_LEN} from "../js/src/codec.js";

test("Firefox loopback fixtures keep the default host address privacy setting", t => {
  const key = "GRPC_DC_FIREFOX_RAW_HOSTS";
  const saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  t.mock.method(ENGINES.firefox, "launch", options => options.firefoxUserPrefs);
  delete process.env[key];
  assert.equal(launchBrowser("firefox"), undefined);
  const loopback = {"media.peerconnection.ice.loopback":true};
  assert.deepEqual(launchBrowser("firefox", {loopback:true}), loopback);
  process.env[key] = "1";
  const raw = {"media.peerconnection.ice.obfuscate_host_addresses":false};
  assert.deepEqual(launchBrowser("firefox"), raw);
  assert.deepEqual(launchBrowser("firefox", {loopback:true}), {...loopback,...raw});
});

test("WebKit isolates concurrent pairs and drains every browser on failure", async () => {
  for (const engine of ["chromium", "firefox", "webkit"]) {
    const seen = new Set();
    const closed = new Set();
    let started = 0, completed = 0;
    const launch = async () => ({
      async close() {
        assert.ok(!closed.has(this));
        closed.add(this);
      }
    });
    const run = async browser => {
      seen.add(browser);
      if (++started === 1) throw Error("navigation crashed");
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(!closed.has(browser));
      completed++;
    };
    await assert.rejects(runBrowserWorkers(engine, 3, launch, run), /navigation crashed/);
    assert.equal(started, 3);
    assert.equal(completed, 2);
    assert.equal(seen.size, engine === "webkit" ? 3 : 1);
    assert.deepEqual(closed, seen);
  }
});

test("tab reuse isolates listeners and rejects failed opens, trials and resets", async () => {
  let opens = 0, closes = 0, resets = 0, events = 0;
  const url = "http://127.0.0.1/browser-test";
  const browser = {
    async newPage() {
      if (++opens === 1) throw Error("page crashed");
      return Object.assign(new EventEmitter(), {
        async close() { closes++; },
        async goto(next) {
          assert.equal(next, url+"/idle.html");
          assert.equal(this.listenerCount("request"), 0);
          if (++resets === 2) throw Error("reset failed");
        },
      });
    },
  };
  for (const engine of ["webkit","all"]) {
    assert.ok(trialFixtures(engine).has("browser-test/idle.html"));
  }
  assert.equal(trialFixtures("firefox").size, 0);
  const tabs = {}, cleanup = [];
  const acquire = attempt => trialPage(attempt, "client", cleanup, url, {request: () => events++});
  const finish = async (attempt, ok = true) => {
    const row = {ok};
    await finishTrial(attempt, row, cleanup.splice(0));
    assert.equal(attempt.closed, true);
    return row;
  };
  const crashed = {browser,tabs};
  await assert.rejects(acquire(crashed), /page crashed/);
  await finish(crashed,false);
  assert.deepEqual(tabs, {});
  assert.equal(opens, 1);

  const first = {browser,tabs};
  const page = await acquire(first);
  page.emit("request");
  assert.ok((await finish(first)).ok);
  assert.equal(tabs.client, page);

  const second = {browser,tabs};
  assert.equal(await acquire(second), page);
  page.emit("request");
  assert.equal(events, 2);
  const result = await finish(second);
  assert.equal(result.ok, false);
  assert.match(result.error, /reset failed/);
  assert.equal(second.cleanupFailed, true);
  assert.deepEqual(tabs, {});
  assert.equal(opens, 2);
  assert.equal(closes, 1);
  const failed = {browser,tabs};
  await acquire(failed);
  await finish(failed,false);
  assert.deepEqual(tabs, {});
  assert.equal(opens, 3);
  assert.equal(closes, 2);
  assert.equal(resets, 2);
});

test("scatter isolates its four roles and discards every tab after failure", async () => {
  const slots = ["coordinator","grpc","connect","client"];
  const tabs = {};
  let opens = 0, closes = 0;
  const browser = {
    async newPage() {
      ++opens;
      return Object.assign(new EventEmitter(), {
        async goto() { assert.equal(this.listenerCount("pageerror"),0); },
        async close() { ++closes; },
      });
    },
  };
  let first;
  for (const ok of [true,false]) {
    const attempt = {browser,tabs};
    const cleanup = [];
    const opened = await Promise.all(slots.map(role =>
      trialPage(attempt,role,cleanup,"http://127.0.0.1",{pageerror:assert.fail})));
    assert.equal(new Set(opened).size,4);
    assert.equal(opens,4);
    if (first) opened.forEach((page,i) => assert.equal(page,first[i]));
    first = opened;
    await finishTrial(attempt,{ok},cleanup);
    assert.equal(Object.keys(tabs).length,ok ? 4 : 0);
    assert.equal(closes,ok ? 0 : 4);
  }
});

test("a page that opens after its peer failed is closed without installing listeners", async () => {
  const {promise,resolve} = Promise.withResolvers();
  let closed = 0;
  const attempt = {browser:{newPage: () => promise}, tabs:{}};
  const cleanup = [];
  const opening = trialPage(attempt,"client",cleanup,"http://127.0.0.1",{
    request: () => assert.fail("unexpected request"),
  });
  const row = {ok:false,error:"peer failed"};
  const finishing = finishTrial(attempt,row,cleanup);
  resolve({
    on() { assert.fail("trial already closed"); },
    off() {},
    async close() { closed++; },
  });
  await Promise.all([opening,finishing]);
  assert.equal(closed,1);
  assert.equal(row.error,"peer failed");
  assert.deepEqual(attempt.tabs,{});
});

test("only a first WebKit local port failure before traffic may restart setup", () => {
  const offerError = {name:"OperationError",message:"The port number is invalid"};
  const reason = bootstrapRetry("webkit",{offerError});
  assert.equal(reason,"WEBKIT_LOCAL_PORT");
  assert.equal(bootstrapRetry("firefox",{offerError}),undefined);
  assert.equal(bootstrapRetry("webkit",{offerError},reason),undefined);
  assert.equal(bootstrapRetry("webkit",{offerError,sent:true}),undefined);
  assert.equal(bootstrapRetry("webkit",{offerError,cleanupFailed:true}),undefined);
  assert.equal(bootstrapRetry("webkit",{offerError:{...offerError,message:"bad SDP"}}),undefined);
  assert.equal(bootstrapRetry("chromium",{networkChanged:true}),"ERR_NETWORK_CHANGED");
  assert.equal(bootstrapRetry("chromium",{networkChanged:true,sent:true}),undefined);
});

// scripts/test-connect-matrix.sh provides the real Rust encoder and binding.
// Emit one message and the beginning of another in a single write. The tail
// cannot be written until shutdown has propagated through the decoder.
for (const complete of [true, false]) {
  test(complete ? "shutdown drains a split frame" : "a truncated final frame still fails", {
    skip: !process.env.CONNECT_ADAPTER && "run scripts/test-connect-matrix.sh mixed",
    timeout: 5000,
  }, async t => {
    const frame = encodeFrame(FrameType.DATA, 1, Uint8Array.of(42));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(frame.length);
    const packet = Buffer.concat([prefix, frame]);
    const start = Buffer.concat([packet, packet.subarray(0, 6)]);
    const tail = complete ? packet.subarray(6) : Buffer.alloc(0);
    endpoints.split = {server: [process.execPath, "-e", `
      process.stdin.on("end", () => process.stdout.end(Buffer.from(${JSON.stringify([...tail])})));
      process.stdin.resume();
      process.stdout.write(Buffer.from(${JSON.stringify([...start])}));
    `]};
    t.after(() => { delete endpoints.split; });
    const cleanup = [];
    const peer = nativePeer("split", "server", cleanup);
    let seen = 0;
    const first = new Promise(resolve => peer.frames.onMessage(() => {
      seen++;
      resolve();
    }));
    t.after(() => cleanup[0]?.());
    peer.run();
    await first;
    const done = cleanup.pop()();
    if (complete) await done;
    else await assert.rejects(done, /UnexpectedEof/);
    assert.equal(seen, complete ? 2 : 1);
  });
}

test("client input can break just before the deadline status reaches stderr", {
  skip: !process.env.CONNECT_ADAPTER && "run scripts/test-connect-matrix.sh mixed",
  timeout: 10000,
}, async t => {
  // Deliver EPIPE immediately before Node consumes the final status. This
  // orders the two independent pipes deterministically without a sleep.
  const row = await runPair("js", "js", false);
  assert.equal(row.ok, true, row.errors.join("\n"));
  const script = "console.error(process.argv[1]); process.exitCode=Number(process.argv[2])";
  let injected = 0;
  const observe = ({process: child}) => child.once("spawn", () => {
    const [, cmd, arg] = child.spawnargs;
    if (cmd !== "-e" || arg !== script) return;
    child.stderr.prependListener("data", chunk => {
      if (String(chunk).includes("deadline=")) {
        injected++;
        child.stdin.emit("error", Object.assign(Error("late reply"), {code: "EPIPE"}));
      }
    });
  });
  const events = channel("child_process");
  events.subscribe(observe);
  t.after(() => events.unsubscribe(observe));

  // Replay the same output through both runners. A missing result or a
  // nonzero exit must remain fatal after EPIPE.
  t.after(() => { delete endpoints.late; });
  for (const [lines, code, failure] of [
    [row.lines, 0, null],
    [row.lines.slice(1), 0, /late reply/],
    [row.lines, 1, /exits 1/],
  ]) {
    endpoints.late = {client: [process.execPath, "-e", script, lines.join("\n"), String(code)]};
    const native = await runPair("late", "js", false);
    assert.equal(native.ok, !failure, native.errors.join("\n"));
    const cleanup = [];
    const peer = nativePeer("late", "client", cleanup);
    peer.frames.onMessage(() => {});
    const done = peer.run();
    try {
      if (failure) await assert.rejects(done, failure);
      else assert.deepEqual((await done).lines, row.lines);
    } finally {
      await Promise.allSettled(cleanup.map(close => close()));
    }
  }
  assert.equal(injected, 6);
});

test("native matrix identifies a late partial frame at the client encoder", {
  skip: !process.env.CONNECT_ADAPTER && "run scripts/test-connect-matrix.sh mixed",
  timeout: 10000,
}, async t => {
  // Complete every RPC, then exit with a length prefix but no payload.
  // The encoder can only diagnose the truncated record after client EOF.
  // Retain the real launcher's environment and optional SDK preloader.
  const cmd = endpoints.js.client;
  const [file, role] = cmd.slice(-2);
  endpoints.truncated = {client: [...cmd.slice(0, -2), "--input-type=module", "-e", `
    import {writeSync} from "node:fs";
    import {pathToFileURL} from "node:url";
    await import(pathToFileURL(process.argv[1]));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(${HEADER_LEN});
    process.on("exit", () => writeSync(1, prefix));
  `, file, role]};
  t.after(() => { delete endpoints.truncated; });
  const row = await runPair("truncated", "js", false);
  assert.equal(row.ok, false);
  assert.deepEqual(row.exits, [0, 0, 1, 0, 0, 0]);
  assert.ok(row.errors.some(msg => /client encode: .*UnexpectedEof/.test(msg)), row.errors.join("\n"));
  assert.ok(row.errors.includes("client encode exited 1"));
});

test("late replies after completion or timeout cannot send into a closed peer", async () => {
  for (const finish of ["success", "timeout", "error"]) {
    let reply;
    const source = {onMessage(fn) { reply = fn; }};
    const sent = [];
    const row = withFrameRelay(async forward => {
      forward(source, {send: frame => sent.push(frame)});
      reply(1);
      if (finish === "error") throw Error("bad result");
      if (finish === "timeout") return new Promise(() => {});
      return 42;
    }, 30);
    if (finish === "success") assert.equal(await row, 42);
    else await assert.rejects(row, finish === "error" ? /bad result/ : /pair timed out/);
    reply(2);
    assert.deepEqual(sent, [1]);
  }
});

test("an active relay error rejects only its own pair", async () => {
  for (const failure of ["send", "inspect"]) {
    let sent = 0;
    const fail = () => { throw Error(failure); };
    const row = withFrameRelay(forward => {
      const source = {onMessage(fn) {
        queueMicrotask(() => { fn(1); fn(2); });
      }};
      forward(source, {send() { sent++; fail(); }}, failure === "inspect" ? fail : undefined);
      return new Promise(() => {});
    });
    const other = withFrameRelay(async () => "unaffected");
    await assert.rejects(row, {message: failure});
    assert.equal(sent, failure === "send" ? 1 : 0);
    assert.equal(await other, "unaffected");
  }
});
