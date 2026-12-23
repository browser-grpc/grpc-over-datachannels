# Shared notes with grpc-dc

Run `node start.mjs` using Node.js 22 or newer and open http://127.0.0.1:8080/. No build or package installation is needed.

Publish a note, then edit it from either side. Start two drafts before publishing to see a revision conflict.

Each edit carries its base revision. A stale edit leaves the draft intact. Copy your changes, load the shared text and reconcile them manually.

Start in two tabs opens a new session using BroadcastChannel for local signaling. Both peers run in your browser. The Node process only serves static files on loopback.

Edit feature.mjs for the UI and handlers. session.mjs connects the peers. gen/ contains the bindings for session.proto. To change the schema, regenerate both JavaScript files with the grpc-dc protoc plugin and replace gen/.
