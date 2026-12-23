import { withEcho } from "./demo.mjs";
import { EchoRequest } from "./app/gen/echo_pb.js";

const labels = {"grpc-web":"gRPC-Web","connect-http":"Connect HTTP",grpc:"gRPC-DC",connect:"Connect mux"};
const count = 50;

// Keep byte instrumentation out of the timed run. Count both directions
// above HTTP headers / SCTP, including all RPC envelopes and trailers in bodies.
export async function benchmark({loopback=false, progress=()=>{}}={}) {
  const rows = [];
  for (const size of [32, 4096]) {
    const req = new EchoRequest({message:"x".repeat(size)});
    const expected = "echo: " + req.message;
    async function call(client) {
      const reply = await client.unary(req);
      if (reply.message !== expected) throw Error("Echo mismatch");
    }
    for (const [protocol,name] of Object.entries(labels)) {
      progress(name + " · " + size + " bytes");
      const bytes = {request:0,response:0};
      const measure = (dir,n) => bytes[dir] += n;
      await withEcho(protocol, call, {loopback, measure});
      const result = await withEcho(protocol, async client => {
        for (let i=0; i<5; i++) await call(client);
        const samples = [];
        const start = performance.now();
        for (let i=0; i<count; i++) {
          const then = performance.now();
          await call(client);
          samples.push(performance.now()-then);
        }
        const elapsed = performance.now()-start;
        samples.sort((a,b)=>a-b);
        const percentile = p => +samples[Math.ceil(count*p)-1].toFixed(3);
        return {p50:percentile(.5),p95:percentile(.95),callsPerSecond:elapsed>0?Math.round(1000*count/elapsed):null};
      }, {loopback, timeout:30000});
      rows.push({protocol,size,...bytes,...result});
    }
  }
  return {http:loopback?"HTTP/1.1 loopback":"in-tab Fetch",webrtc:"two peers in one tab",count,rows};
}

function render(target, report) {
  const table = document.createElement("table");
  const add = (parent, values, tag) => {
    const row = parent.insertRow();
    for (const v of values) {
      const cell = document.createElement(tag);
      cell.textContent = v ?? "—";
      row.append(cell);
    }
  };
  add(table.createTHead(), ["Path","Payload B","Request B","Reply B","p50 ms","p95 ms","Calls/s"],"th");
  const body = table.createTBody();
  for (const r of report.rows) {
    const latency = n => n === 0 ? "< tick" : n;
    add(body,[labels[r.protocol],r.size,r.request,r.response,latency(r.p50),latency(r.p95),r.callsPerSecond],"td");
  }
  target.replaceChildren(table);
}
const button = document.querySelector("#measure");
button.addEventListener("click", async () => {
  const status = document.querySelector("#progress");
  const target = document.querySelector("#results");
  button.disabled = true;
  target.replaceChildren();
  try {
    const report = await benchmark({progress: text=>status.textContent=text});
    render(target,report);
    status.textContent = "Complete · < tick means below the browser timer resolution.";
  } catch (e) {
    console.error(e);
    status.textContent = "Could not complete all calls. Check WebRTC availability or use the loopback runner.";
  } finally {
    button.disabled = false;
  }
});
