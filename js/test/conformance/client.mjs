import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { exercise } from "./exercise.mjs";
import { tcpFrameChannel } from "../tcp-frame-channel.mjs";
import { createConnectMuxChannel } from "../../src/connectmux.js";
import { checkedFrames, descriptor, muxOptions, generated, messages, requests, reply } from "./runner.mjs";

let gateway;
const cleanup = () => gateway?.kill();
process.on("exit", cleanup);
process.on("SIGTERM", () => process.exit(0));

async function connect(host, port) {
  gateway = spawn(process.env.CONNECT_GATEWAY_BIN, [
    "--tcp", "127.0.0.1:0", "--backend", host + ":" + port,
    ...(descriptor ? ["--dcs1-descriptor",descriptor] : []),
  ], { stdio: ["ignore", "ignore", "pipe"] });
  for await (const line of createInterface({input: gateway.stderr})) {
    const match = line.match(/^connect_gateway listening on 127\.0\.0\.1:(\d+),/);
    if (match) return tcpFrameChannel(Number(match[1]));
    console.error(line);
  }
  throw new Error("gateway failed to start");
}

let target, channel, run, session;
try {
  for await (const req of requests("Client")) {
    const address = req.host + ":" + req.port;
    if (target !== address) {
      await session?.close();
      channel?.close();
      cleanup();
      channel = checkedFrames(await connect(req.host, req.port));
      target = address;
      if (process.env.CONNECT_BROWSER) {
        const { browserPeer } = await import("../../../browser-test/connect-conformance.mjs");
        session = await browserPeer("client");
        channel.onMessage(session.frames.send);
        session.frames.onMessage(channel.send);
        run = session.exercise;
      } else {
        const client = new generated.ConformanceServiceClient(createConnectMuxChannel(channel,muxOptions));
        run = req => exercise(req, client, messages);
      }
    }
    const timer = setTimeout(() => {
      console.error("stalled RPC", req.testName);
      process.exit(1);
    }, 15000);
    try {
      const value = await run(req);
      await reply("Client", {testName: req.testName, result: {case: "response", value}});
    } finally {
      clearTimeout(timer);
    }
  }
} finally {
  await session?.close();
  channel?.close();
  cleanup();
}
