// Real browser -> TURN allocation -> listener allocation -> Rust Echo.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, firefox, webkit } from "playwright";
import dgram from "node:dgram";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "webrtc/rust/target/debug/dc-relay");
const children = [];
function start(cmd, args, env = process.env) {
  const p = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "inherit"] });
  children.push(p);
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  p.line = async () => {
    const timer = setTimeout(() => p.kill(), 22000);
    const { value } = await lines.next();
    clearTimeout(timer);
    assert.ok(value, "expected output from " + cmd);
    return value;
  };
  return p;
}

const dir = await mkdtemp(join(tmpdir(), "dc-test-"));
const engine = { chromium, firefox, webkit }[process.argv[2] ?? "chromium"];
const browser = await engine.launch(
  engine === chromium
    ? {
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      }
    : engine === firefox
      ? {
          firefoxUserPrefs: {
            "media.peerconnection.ice.loopback": true,
            "media.peerconnection.ice.obfuscate_host_addresses": false,
          },
        }
      : {},
);
try {
  const echo = start(
    join(root, "rust/target/debug/examples/rendezvous_echo"),
    [],
  );
  const descriptor = JSON.parse(await echo.line());
  const page = await browser.newPage();
  let directPort = descriptor.port;
  await page.route("http://localhost/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/rendezvous.json")
      return route.fulfill({
        json: {
          ...descriptor,
          port: directPort,
          candidates: undefined,
        },
      });
    if (
      path === "/browser-test/rendezvous_turn_page.html" ||
      path.startsWith("/js/")
    )
      return route.fulfill({ path: join(root, path) });
    return route.abort();
  });
  await page.goto("http://localhost/browser-test/rendezvous_turn_page.html");
  const direct = await page.evaluate(() =>
    window.__runRendezvousTurn({ mode: "auto" }),
  );
  assert.equal(direct.route.route, "direct");
  assert.equal(direct.unary, "echo: hello-turn");
  directPort = 9;
  for (const external of [false, true]) {
    const env = {
      ...process.env,
      GRPC_DC_RELAY_SECRET: randomBytes(32).toString("hex"),
      // Firefox declines very short leases. Other engines exercise early renewal.
      GRPC_DC_RELAY_LIFETIME: engine === firefox ? "600" : "4",
    };
    const issue = (role) =>
      external
        ? "dcuser\ndcpass\n"
        : execFileSync(bin, ["issue", "test", role, "90"], {
            env,
            encoding: "utf8",
          });
    const file = join(dir, "listener");
    await writeFile(file, issue("listen"), { mode: 0o600 });
    const [username, credential] = issue("dial").trim().split("\n");
    const sock = dgram.createSocket("udp4");
    await new Promise((r) => sock.bind(0, "127.0.0.1", r));
    const { port } = sock.address();
    sock.close();
    const addr = "127.0.0.1:" + port;
    const serve = () => start(bin, ["serve", addr], env);
    let server;
    if (external) {
      server = spawn(
        "turnserver",
        [
          "-n",
          "--listening-ip=127.0.0.1",
          "--listening-port=" + port,
          "--relay-ip=127.0.0.1",
          "--realm=dc.test",
          "--user=dcuser:dcpass",
          "--lt-cred-mech",
          "--allowed-peer-ip=127.0.0.1",
          "--allow-loopback-peers",
          "--no-cli",
          "--no-tls",
          "--no-dtls",
        ],
        { stdio: "ignore" },
      );
      children.push(server);
      await sleep(800);
      assert.equal(server.exitCode, null);
    } else {
      server = serve();
      assert.equal(await server.line(), "LISTEN " + addr);
    }
    const listener = start(bin, ["expose", "127.0.0.1:" + descriptor.port], {
      ...process.env,
      GRPC_DC_RELAY_ADDR: addr,
      GRPC_DC_RELAY_CREDENTIALS: file,
    });
    async function check(mode = "auto") {
      const line = await listener.line();
      assert.match(line, /^RELAY /);
      const [host, p] = line.slice(6).split(":");
      const relay = {
        host,
        port: Number(p),
        iceServers: [{ urls: "turn:" + addr, username, credential }],
      };
      const result = await page.evaluate(
        ({ mode, relay }) =>
          window.__runRendezvousTurn({
            mode,
            directTimeoutMs: 250,
            timeoutMs: 7000,
            relay,
          }),
        { mode, relay },
      );
      assert.ok(["relay", "prflx"].includes(result.localType));
      assert.equal(result.remoteType, "relay");
      assert.equal(result.route.route, "relay");
      assert.equal(result.route.reason, mode === "auto" ? "timeout" : "forced");
      assert.equal(result.unary, "echo: hello-turn");
      console.log(external ? "coturn" : "dc-relay", result);
    }
    if (!external && engine !== firefox) await sleep(5100); // must survive the first lease
    await check();
    if (!external) {
      server.kill();
      assert.equal(await listener.line(), "WITHDRAW");
      server = serve();
      await server.line();
      await check();
      await writeFile(file, issue("listen"));
      assert.equal(await listener.line(), "WITHDRAW");
      await check("relay");
    }
    listener.kill();
    server.kill();
  }
} finally {
  for (const p of children) p.kill();
  await browser.close();
  await rm(dir, { recursive: true });
}
