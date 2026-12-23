# Three in a row with grpc-dc

Run `node start.mjs` using Node.js 22 or newer and open http://127.0.0.1:8080/. No build or package installation is needed.

Take turns on a four-by-four board. A plays circles and B plays diamonds. Connect three in any direction to win.

Each move carries a cell number and a turn number. Both peers validate the turn before changing the board.

Start in two tabs opens a new session using BroadcastChannel for local signaling. Both peers run in your browser. The Node process only serves static files on loopback.

Edit feature.mjs for the UI and handlers. session.mjs connects the peers. gen/ contains the bindings for session.proto. To change the schema, regenerate both JavaScript files with the grpc-dc protoc plugin and replace gen/.
