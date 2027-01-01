// A browser matrix worker reuses its browser, but each peer needs a
// separate context. Check behavior even if MiniBrowser reports a fallback
// to its default network session.
import assert from "node:assert/strict";
import { launchBrowser, runEngines, startStaticServer } from "./harness.mjs";

const { server, pageUrl } = await startStaticServer("isolation.html", {
  fixtures: new Map([["isolation.html", "<!doctype html><title>Isolation</title>"]]),
});

async function open(browser) {
  const page = await browser.newPage();
  await page.goto(pageUrl);
  return page;
}

function write(page, marker) {
  return page.evaluate(async value => {
    document.cookie = "peer=" + value;
    localStorage.setItem("peer", value);
    sessionStorage.setItem("peer", value);
    await caches.open(value);
  }, marker);
}

async function verify(page, marker) {
  const state = await page.evaluate(async () => ({
    cookie: document.cookie,
    local: localStorage.getItem("peer"),
    session: sessionStorage.getItem("peer"),
    caches: await caches.keys(),
  }));
  assert.deepEqual(state, {
    cookie: marker ? "peer=" + marker : "",
    local: marker, session: marker, caches: marker ? [marker] : [],
  });
}

try {
  await runEngines(process.argv[2] ?? "all", async name => {
    const browser = await launchBrowser(name);
    try {
      const [a, b] = await Promise.all([open(browser), open(browser)]);
      await write(a, "client");
      await verify(b, null);
      await write(b, "server");
      await Promise.all([a.reload(), b.reload()]);
      await verify(a, "client");
      await verify(b, "server");
      await Promise.all([a.close(), b.close()]);
      await verify(await open(browser), null);
      console.log(name, "peer context isolation OK");
    } finally {
      await browser.close();
    }
  });
} finally {
  server.close();
}
