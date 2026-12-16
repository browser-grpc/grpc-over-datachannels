import { rendezvousChannel } from "/js/src/rendezvous.js";
import { EchoClient } from "/js/examples/echo_grpc_dc.js";
import { EchoRequest } from "/js/examples/echo_pb.js";

export async function dial() {
  const channel = await rendezvousChannel(await (await fetch("/descriptor")).json());
  const client = new EchoClient(channel);
  const pc = channel.peerConnection;
  return {
    pc,
    async call(message) {
      const result = await client.unary(new EchoRequest({ message }), { timeout: 5000 });
      if (result.message !== message) throw new Error("Echo response mismatch");
      return result.message;
    },
    async sample() {
      const stats = await pc.getStats();
      const reports = [...stats.values()];
      const transport = reports.find((row) => row.type === "transport" && row.selectedCandidatePairId);
      const pair =
        stats.get(transport?.selectedCandidatePairId) ??
        reports.find((row) => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
      const rtt = pair?.currentRoundTripTime;
      const state = pc.iceConnectionState;
      if (state !== "closed") {
        const res = await fetch("/sample", {
          method: "POST",
          headers: {
            "X-ICE": state,
            "X-RTT-US": Number.isFinite(rtt) ? Math.round(rtt * 1e6) : "-",
          },
        });
        if (!res.ok) throw new Error("Telemetry rejected");
      }
      return { state, rtt };
    },
    close: () => channel.closeRendezvous(),
  };
}

const el = (id) => document.getElementById(id);
let session,
  count = 0;
el("profile").onchange = async (event) => {
  const input = event.target;
  input.disabled = true;
  try {
    const result = await fetch("/profile", {
      method: "POST",
      headers: { "X-Profile": input.checked ? "degraded" : "clean" },
    });
    if (!result.ok) throw new Error("Profile change rejected");
  } catch (error) {
    input.checked = !input.checked;
    el("reply").textContent = error.message;
  } finally {
    input.disabled = false;
  }
};
el("connect").onclick = async () => {
  if (session) {
    session.close();
    session = null;
    el("ice").textContent = "Closed";
    el("rtt").textContent = "—";
    el("connect").textContent = "Connect";
    return;
  }
  el("connect").disabled = true;
  el("ice").textContent = "Checking";
  let active;
  try {
    active = await dial();
    session = active;
    el("connect").textContent = "Disconnect";
    while (session === active) {
      const message = await active.call("Echo " + (count + 1));
      const { state, rtt } = await active.sample();
      const link = await (await fetch("/link")).json();
      if (session !== active) break;
      el("ice").textContent = state;
      el("rtt").textContent = rtt == null ? "Unavailable" : (rtt * 1000).toFixed(2) + " ms";
      el("loss").textContent = link.loss + "%";
      el("calls").textContent = String(++count);
      el("reply").textContent = message + " received";
      el("connect").disabled = false;
      await new Promise((done) => setTimeout(done, 300));
    }
  } catch (error) {
    if (active && active !== session) return;
    session?.close();
    session = null;
    el("ice").textContent = "Failed";
    el("reply").textContent = error.message;
    el("connect").textContent = "Reconnect";
  } finally {
    if (!session || session === active) el("connect").disabled = false;
  }
};
window.addEventListener("pagehide", () => session?.close());
