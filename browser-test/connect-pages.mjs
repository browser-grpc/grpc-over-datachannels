import assert from "node:assert/strict";
import { verified } from "../js/test/connect-native.mjs";

import {browserTargets} from "./runtime-targets.generated.mjs";

// The matrix supplies lang, transport and role on every request.
export const pages = Object.fromEntries(browserTargets.map(([id, , client, , server]) =>
  [id, [client, server].map(path => path.split("?")[0])]));

export function verify(out, client) {
  if (out.lines) {
    assert.ok(verified(out.lines), out.lines.join(" | "));
    return;
  }
  assert.equal(out.unary, "echo: hello");
  const three = ["rust", "dart"].includes(client);
  assert.deepEqual(out.ticks, three ? ["tick#0", "tick#1", "tick#2"] : [0, 1, 2]);
  assert.equal(out.joined, three ? "a+b+c" : "a+b");
  assert.deepEqual(out.echoed, ["x", "y"]);
  assert.equal(out.deadlineCode, 4);
  assert.equal(out.unaryFailureCode, 3);
  assert.equal(out.metadataMessage, "echo: hello [meta]");
  assert.equal(out.serverStreamFailureCode, 3);
  assert.equal(out.bidiFailureCode, 3);
  assert.equal(out.unknownMethodCode, 12);
  assert.equal(out.cancelTerminated, true);
}

// WebKit can stall while creating many fresh browser contexts. A fresh
// document on the same isolated origin tears down the old workers, sockets
// and JS heap without the process swap triggered by about:blank.
export function trialFixtures(engine, entries) {
  const fixtures = new Map(entries);
  if (engine === "webkit" || engine === "all") fixtures.set("browser-test/idle.html","<!doctype html><title>Idle</title>");
  return fixtures;
}

// A fourth simultaneous tab can crash WebKit during local navigation
// even when navigations are queued. Limit each instance to one pair.
// Other engines can safely share a process across the bounded worker pool.
export async function runBrowserWorkers(engine, count, launch, run) {
  async function join(n, task) {
    const results = await Promise.allSettled(Array.from({length:n}, () => task()));
    const failure = results.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
  }
  async function group(n) {
    const browser = await launch();
    try {
      await join(n, () => run(browser));
    } finally {
      await browser.close();
    }
  }
  if (engine === "webkit") await join(count, () => group(1));
  else await group(count);
}

// Each worker runs one pair at a time. Only return a live tab after
// teardown succeeds. A rejected newPage must fail its own row exactly
// once, without poisoning the remaining pairs or being retried.
export async function trialPage(attempt, role, cleanup, pageUrl, listeners = {}) {
  const {browser, tabs} = attempt;
  const opening = Promise.resolve(tabs?.[role] ?? browser.newPage());
  if (tabs) delete tabs[role];
  const events = Object.entries(listeners);
  // Register before awaiting. The other endpoint may fail first.
  cleanup.push(async () => {
    const page = await opening.catch(() => null);
    if (!page) return; // The caller already observes the open error.
    for (const [event, listener] of events) page.off(event, listener);
    if (!tabs || !attempt.complete) return page.close();
    try {
      await page.goto(pageUrl+"/idle.html", {timeout:5000});
      tabs[role] = page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  });
  const page = await opening;
  if (!attempt.closed) for (const [event, listener] of events) page.on(event, listener);
  return page;
}

export async function finishTrial(attempt, row, cleanup) {
  attempt.closed = true;
  attempt.complete = row.ok;
  const closed = await Promise.allSettled(cleanup.map(close => close()));
  for (const result of closed) if (result.status === "rejected") {
    row.ok = false;
    row.error = [row.error, String(result.reason)].filter(Boolean).join(" ");
    attempt.cleanupFailed = true;
  }
}

// A local WebKit offer may fail before an answer or a data channel exists.
// Never restart negotiation after the relay sees application traffic.
export function bootstrapRetry(engine, attempt, previous) {
  if (previous || attempt.sent || attempt.cleanupFailed) return;
  if (attempt.networkChanged) return "ERR_NETWORK_CHANGED";
  const error = attempt.offerError;
  if (engine === "webkit" && error?.name === "OperationError" &&
      error.message === "The port number is invalid") return "WEBKIT_LOCAL_PORT";
}

// Native stdout can yield another frame while peers are being closed.
// Stop both directions before cleanup. During the trial, EventTarget errors
// belong to this pair and must reach its result, not the process handler.
export async function withFrameRelay(run, timeoutMs = 30000) {
  let rejectPair, active = true;
  const failure = new Promise((_, reject) => { rejectPair = reject; });
  function fail(error) {
    active = false;
    rejectPair(error);
  }
  function forward(from, to, inspect) {
    from.onMessage(frame => {
      if (!active) return;
      try {
        inspect?.(frame);
        to.send(frame);
      } catch (error) {
        fail(error);
      }
    });
  }
  const timer = setTimeout(() => fail(Error("pair timed out")), timeoutMs);
  try {
    return await Promise.race([failure, Promise.resolve().then(() => run(forward))]);
  } finally {
    active = false;
    clearTimeout(timer);
  }
}
