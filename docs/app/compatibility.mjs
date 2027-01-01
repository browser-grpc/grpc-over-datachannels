// Shared by CI and the local browser viewer. Only render fixed labels and
// counts. Never include messages, request headers or subprocess logs.
import {languages} from "./gen/targets.mjs";
const engines = ["chromium", "firefox", "webkit"];
const roles = ["client", "server", "both"];
const pair = (a, b) => a + "/" + b;
const native = languages.map(x => "native/" + x);

export {engines, languages};

// A setup retry is allowed only before the first RPC frame.
export function setupRetry(row) {
  if (row.assetReload === undefined && row.offerRetry === undefined) return false;
  const reload = row.assetReload === "ERR_NETWORK_CHANGED" && row.offerRetry === undefined;
  const offer = row.engine === "webkit" && row.offerRetry === "WEBKIT_LOCAL_PORT" &&
    row.assetReload === undefined;
  return engines.includes(row.engine) && (reload || offer) ? true : null;
}

export function hasCodecEvidence(row, codec) {
  const expected = {Unary:[1,1], ServerStream:[1,3], ClientStream:[2,1], Bidi:[2,2]};
  const proof = row.wire ?? row.output?.wire;
  return row.ok === true && proof?.codec === codec &&
    Number.isSafeInteger(proof.bytes) && proof.bytes > 0 &&
    Number.isSafeInteger(proof.frames) && proof.frames >= 13 &&
    Object.entries(expected).every(([mode,counts]) => counts.every((min,i) => {
      const actual = proof.successful?.[mode]?.[i];
      return Number.isSafeInteger(actual) && actual >= min;
    }));
}

function hasEdgeEvidence(row, codec) {
  if (!Array.isArray(row.requests)) return false;
  if (row.transport === "connect") return row.requests.includes("/grpc-dc/signal");
  const methods = ["Bidi","ClientStream"];
  if (row.transport !== "http" || !Array.isArray(row.sockets) ||
      !["Unary","ServerStream"].every(name => row.requests.includes("/echo.Echo/" + name)) ||
      !methods.every(name => row.sockets.includes("/echo.Echo/" + name))) return false;
  if (codec === "protobuf") return true;
  return row.types?.["/echo.Echo/Unary"] === "application/dcs1" &&
    row.types?.["/echo.Echo/ServerStream"] === "application/connect+dcs1" &&
    Array.isArray(row.frames) && methods.every(name => ["framesent","framereceived"].every(event =>
      row.frames.includes(event+" /echo.Echo/"+name)));
}

export function report(files, browserOnly = false, codecEngine = null) {
  let passed = 0, total = 0, invalid = 0, retries = 0, html = "";
  const rows = (name, engine) => {
    const list = files.get(name + ".json") ?? [];
    if (!Array.isArray(list)) throw Error("Expected a list in " + name);
    return list.filter(row => {
      if (row.engine === engine) return true;
      invalid++;
      return false;
    });
  };
  function grid(title, clients, servers, records, key, ok = r => r.ok === true) {
    const status = new Map(), retried = new Set();
    for (const record of records) {
      const id = key(record);
      const retry = setupRetry(record);
      if (retry === null) invalid++;
      if (retry !== false) retried.add(id);
      status.set(id, status.has(id) ? "duplicate" : ok(record) ? "pass" : "fail");
    }
    let count = 0;
    const body = clients.map(client => {
      const cells = servers.map(server => {
        const id = pair(client, server);
        const state = status.get(id) ?? "missing";
        status.delete(id);
        if (state === "pass") count++;
        const retry = retried.has(id) ? " · setup retried" : "";
        return '<td class="' + state + '" title="' + client + ' → ' + server + ' · ' + state + retry + '">' +
          (state === "pass" ? (retry ? "✓*" : "✓") : state) + "</td>";
      }).join("");
      return '<tr><th scope="row">' + client + "</th>" + cells + "</tr>";
    }).join("");
    retries += retried.size;
    invalid += status.size;
    const size = clients.length * servers.length;
    total += size;
    passed += count;
    html += '<details' + (size !== count ? ' open' : '') + '><summary>' + title + ' · ' +
      count + '/' + size + (retried.size ? ' · setup retried for ' + retried.size : '') + '</summary><div><table><thead><tr><th>From ↓ To →</th>' +
      servers.map(label => '<th scope="col">' + label + '</th>').join("") +
      '</tr></thead><tbody>' + body + '</tbody></table></div></details>';
  }
  const keys = row => pair(row.client, row.server);
  const known = browserOnly ? languages : [...languages, ...native];
  function endpointGrids(profile, label, selected, valid) {
    // The native grid is shared by all browsers. Count it once per profile.
    if (!browserOnly) {
      grid("Native → Native · " + label, languages, languages,
        rows("native-" + profile), keys, valid);
    }
    for (const engine of selected) {
      const mixed = rows(engine + "-" + profile, engine);
      invalid += mixed.filter(r => !known.includes(r.client) || !known.includes(r.server) ||
        (native.includes(r.client) && native.includes(r.server))).length;
      const groups = browserOnly ? [languages] : [languages, native];
      const name = group => group === native ? "Native" : engine;
      for (const from of groups) for (const to of groups) {
        if (from === native && to === native) continue;
        grid(name(from) + " → " + name(to) + " · " + label, from, to,
          mixed.filter(r => from.includes(r.client) && to.includes(r.server)), keys, valid);
      }
    }
  }
  if (codecEngine) {
    if (codecEngine !== "all" && !engines.includes(codecEngine)) throw Error("Unknown browser");
    const selected = codecEngine === "all" ? engines : [codecEngine];
    for (const codec of ["protobuf","dcs1"]) {
      endpointGrids(codec, codec, selected, row => hasCodecEvidence(row, codec));
    }
    const ok = passed === total && invalid === 0;
    const summary = (ok ? "Passed" : "Incomplete or failed") + " · " + passed + "/" + total +
      " codec pairings · " + passed * 4 + "/" + total * 4 + " RPC modes · " + invalid + " unexpected results · " + retries + " setup retries (*)";
    return {ok,summary,html:'<h2 class="' + (ok ? "pass" : "fail") + '">' + summary +
      '</h2><p>Each passing pair exchanged independently decoded requests and responses in all four RPC modes.</p>' + html};
  }
  endpointGrids("mux", "Connect mux", ["chromium"]);
  for (const codec of ["protobuf","dcs1"]) {
    const suffix = codec === "dcs1" ? "-dcs1" : "";
    const label = suffix ? "DCS1" : "protobuf";
    const valid = r => r.ok === true && r.codec === codec;
    if (!browserOnly) {
      const http = rows("native-http" + suffix);
      const modes = ["h2c", "TLS + WebSocket"];
      invalid += http.filter(r => !modes.includes(r.transport)).length;
      for (const mode of modes) grid("Native → Native · " + mode + " · " + label, languages, languages,
        http.filter(r => r.transport === mode), keys,valid);
    }
    for (const engine of engines) {
      grid(engine + " → HTTP or WebRTC gateway · " + label, languages, ["HTTP + WebSocket", "WebRTC"],
        rows(engine + "-edge" + suffix, engine), r => pair(r.client,
          r.transport === "connect" ? "WebRTC" : r.transport === "http" ? "HTTP + WebSocket" : "?"),
        r => valid(r) && hasEdgeEvidence(r,codec));
    }
  }
  // All roles and engines must run the same pinned profile.
  let reference;
  for (const suffix of ["","-dcs1"]) {
    const suites = [];
    for (const engine of ["node", ...engines]) {
      for (const role of roles) {
        const path = (engine === "node" ? "" : engine + "/") + role + suffix + ".json";
        if (!files.has(path)) continue;
        const tests = files.get(path)?.tests ?? [];
        const names = new Set(tests.map(t => t.name));
        const complete = tests.length === 67 && names.size === 67 &&
          tests.every(t => typeof t.name === "string" && t.name.length && t.outcome === "passed");
        if (!reference && complete) reference = names;
        suites.push({engine, role, ok: complete && tests.every(t => reference.has(t.name))});
      }
    }
    grid("Upstream conformance · 67 cases · " + (suffix ? "DCS1" : "protobuf") + " mux", ["node", ...engines], roles, suites, r => pair(r.engine, r.role));
  }
  const ok = passed === total && invalid === 0;
  const summary = (ok ? "Passed" : "Incomplete or failed") + " · " + passed + "/" + total +
    " checks · " + invalid + " unexpected results · " + retries + " setup retries (*)";
  return {ok, summary, html: '<h2 class="' + (ok ? "pass" : "fail") + '">' + summary +
    '</h2><p>Each pairing counts once. Each complete 67-case conformance run counts once. ' +
    'The upstream profile covers Basic, Errors and Duplicate Metadata over h2c with protobuf and identity compression. DCS1 applies only to the internal mux.</p>' + html};
}
