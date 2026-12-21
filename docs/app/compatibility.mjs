// Shared by CI and the local browser viewer. Only render fixed labels and
// counts. Never include messages, request headers or subprocess logs.
const languages = "c cpp csharp dart go java js kotlin lua php python ruby rust scala swift zig".split(" ");
const engines = ["chromium", "firefox", "webkit"];
const roles = ["client", "server", "both"];
const pair = (a, b) => a + "/" + b;
const native = languages.map(x => "native/" + x);

export function report(files, browserOnly = false) {
  let passed = 0, total = 0, invalid = 0, html = "";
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
    const status = new Map();
    for (const record of records) {
      const id = key(record);
      status.set(id, status.has(id) ? "duplicate" : ok(record) ? "pass" : "fail");
    }
    let count = 0;
    const body = clients.map(client => {
      const cells = servers.map(server => {
        const id = pair(client, server);
        const state = status.get(id) ?? "missing";
        status.delete(id);
        if (state === "pass") count++;
        return '<td class="' + state + '" title="' + client + ' → ' + server + ' · ' + state + '">' +
          (state === "pass" ? "✓" : state) + "</td>";
      }).join("");
      return '<tr><th scope="row">' + client + "</th>" + cells + "</tr>";
    }).join("");
    invalid += status.size;
    const size = clients.length * servers.length;
    total += size;
    passed += count;
    html += '<details' + (size !== count ? ' open' : '') + '><summary>' + title + ' · ' +
      count + '/' + size + '</summary><div><table><thead><tr><th>From ↓ To →</th>' +
      servers.map(label => '<th scope="col">' + label + '</th>').join("") +
      '</tr></thead><tbody>' + body + '</tbody></table></div></details>';
  }
  const keys = row => pair(row.client, row.server);
  const mux = rows("chromium-mux", "chromium");
  const known = browserOnly ? languages : [...languages, ...native];
  invalid += mux.filter(r => !known.includes(r.client) || !known.includes(r.server) ||
    (native.includes(r.client) && native.includes(r.server))).length;
  for (const from of browserOnly ? [languages] : [languages, native]) {
    for (const to of browserOnly ? [languages] : [languages, native]) {
      const name = group => group === native ? "Native" : "Chromium";
      if (from === native && to === native) {
        grid("Native → Native · Connect mux", languages, languages, rows("native-mux"), keys);
      } else {
        grid(name(from) + " → " + name(to) + " · Connect mux", from, to,
          mux.filter(r => from.includes(r.client) && to.includes(r.server)), keys);
      }
    }
  }
  if (!browserOnly) {
    const http = rows("native-http");
    const modes = ["h2c", "TLS + WebSocket"];
    invalid += http.filter(r => !modes.includes(r.transport)).length;
    for (const mode of modes) grid("Native → Native · " + mode, languages, languages,
      http.filter(r => r.transport === mode), keys);
  }
  for (const engine of engines) {
    grid(engine + " → HTTP or WebRTC gateway", languages, ["HTTP + WebSocket", "WebRTC"],
      rows(engine + "-edge", engine), r => pair(r.client,
        r.transport === "connect" ? "WebRTC" : r.transport === "http" ? "HTTP + WebSocket" : "?"));
  }
  // All roles and engines must run the same pinned profile.
  let reference;
  const suites = [];
  for (const engine of ["node", ...engines]) {
    for (const role of roles) {
      const path = (engine === "node" ? "" : engine + "/") + role + ".json";
      if (!files.has(path)) continue;
      const tests = files.get(path)?.tests ?? [];
      const names = new Set(tests.map(t => t.name));
      const complete = tests.length === 67 && names.size === 67 &&
        tests.every(t => typeof t.name === "string" && t.name.length && t.outcome === "passed");
      if (!reference && complete) reference = names;
      suites.push({engine, role, ok: complete && tests.every(t => reference.has(t.name))});
    }
  }
  grid("Upstream conformance · 67 cases per run", ["node", ...engines], roles, suites, r => pair(r.engine, r.role));
  const ok = passed === total && invalid === 0;
  const summary = (ok ? "Passed" : "Incomplete or failed") + " · " + passed + "/" + total +
    " checks · " + invalid + " unexpected results";
  return {ok, summary, html: '<h2 class="' + (ok ? "pass" : "fail") + '">' + summary +
    '</h2><p>Each pairing counts once. Each complete 67-case conformance run counts once. ' +
    'The profile covers Basic, Errors and Duplicate Metadata over h2c with protobuf and identity compression.</p>' + html};
}
