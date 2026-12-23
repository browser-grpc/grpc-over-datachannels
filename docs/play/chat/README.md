# Peer chat with grpc-dc

Run `node start.mjs` using Node.js 22 or newer and open http://127.0.0.1:8080/. No build or package installation is needed.

Write from either side and watch the reply arrive on the other. Send literal HTML to see how the receiver treats text.

Each message gets a delivery receipt. Each peer keeps the most recent 100 messages in memory.

Start in two tabs opens a new session using BroadcastChannel for local signaling. Both peers run in your browser. The Node process only serves static files on loopback.

Edit feature.mjs for the UI and handlers. session.mjs connects the peers. gen/ contains the bindings for session.proto. To change the schema, regenerate both JavaScript files with the grpc-dc protoc plugin and replace gen/.
