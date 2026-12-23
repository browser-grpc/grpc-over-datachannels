# File transfer with grpc-dc

Run `node start.mjs` using Node.js 22 or newer and open http://127.0.0.1:8080/. No build or package installation is needed.

Choose a file up to 1 MiB. Send it in chunks and save the copy on the receiving side.

The receiver checks offsets and returns a SHA-256 digest. The sender compares it with the original bytes. Only save files you trust.

Start in two tabs opens a new session using BroadcastChannel for local signaling. Both peers run in your browser. The Node process only serves static files on loopback.

Edit feature.mjs for the UI and handlers. session.mjs connects the peers. gen/ contains the bindings for session.proto. To change the schema, regenerate both JavaScript files with the grpc-dc protoc plugin and replace gen/.
