// Only signaling and the upstream runner's control messages use Playwright.
// The RPCs cross an actual SCTP DataChannel to the repository's WebRTC peer.
import { join } from "node:path";
import { launchBrowser, ROOT } from "./harness.mjs";
import { Peer } from "../webrtc/js/peer.js";
import { connectFrameChannel } from "../js/src/connectmux.js";

export async function browserPeer(role) {
  const engine = process.env.CONNECT_BROWSER;
  const browser = await launchBrowser(engine);
  let peer;
  const close = async () => {
    await browser.close();
    await peer?.close();
  };
  const timer = setTimeout(() => {
    console.error(engine, role, "DataChannel setup timed out");
    process.exit(1);
  }, 30000);
  try {
    const page = await browser.newPage();
    page.on("pageerror", err => console.error(engine, err));
    const files = new Map();
    for (const file of ["service_grpc_dc.js", "service_pb.js", "config_pb.js", "any_pb.js"]) {
      files.set("/gen/" + file, join(process.env.CONFORMANCE_GEN, file));
    }
    for (const file of ["js/src/connectmux.js", "js/test/conformance/exercise.mjs", "js/test/conformance/handlers.mjs"]) {
      files.set("/" + file, join(ROOT, file));
    }
    await page.route("**/*", route => {
      const {pathname} = new URL(route.request().url());
      if (pathname === "/") return route.fulfill({contentType: "text/html", body: "<!doctype html>"});
      if (!files.has(pathname)) return route.abort();
      return route.fulfill({contentType: "text/javascript", path: files.get(pathname)});
    });
    await page.goto("http://127.0.0.1/");
    const offer = await page.evaluate(async () => {
      const pc = window.pc = new RTCPeerConnection();
      const dc = window.dc = pc.createDataChannel("connect");
      window.opened = new Promise(resolve => dc.onopen = () => resolve());
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== "complete") {
        await new Promise(resolve => pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolve();
        });
      }
      return pc.localDescription.sdp;
    });
    peer = await Peer.create();
    const answer = peer.handleOffer(offer);
    await page.evaluate(sdp => window.pc.setRemoteDescription({type: "answer", sdp: sdp}), answer);
    const endpoint = await peer.connect();
    const dc = await new Promise(resolve => endpoint.onchannel = resolve);
    if (dc.readyState !== "open") await new Promise(resolve => dc.addEventListener("open", resolve));
    const frames = connectFrameChannel(dc);
    await page.evaluate(async role => {
      const mux = await import("/js/src/connectmux.js");
      const generated = await import("/gen/service_grpc_dc.js");
      const messages = await import("/gen/service_pb.js");
      await window.opened;
      const frames = mux.connectFrameChannel(window.dc);
      if (role === "server") {
        const {Any} = await import("/gen/any_pb.js");
        const {conformanceHandlers} = await import("/js/test/conformance/handlers.mjs");
        const handlers = conformanceHandlers(messages, Any);
        mux.serveGeneratedService(frames, generated.createConformanceServiceService(handlers));
      } else {
        const {exercise} = await import("/js/test/conformance/exercise.mjs");
        const client = new generated.ConformanceServiceClient(mux.createConnectMuxChannel(frames));
        window.exercise = request => exercise(request, client, messages);
      }
    }, role);
    return {
      frames, close,
      exercise: request => page.evaluate(req => window.exercise(req), {
        ...request,
        // protobuf-es can return a Node Buffer view into the runner frame.
        // Playwright serializes standard typed arrays across browser realms.
        requestMessages: request.requestMessages.map(({typeUrl, value}) => ({
          typeUrl, value: new Uint8Array(value),
        })),
      }),
    };
  } catch (err) {
    await close();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
