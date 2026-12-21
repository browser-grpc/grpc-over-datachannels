# Browser Echo in 16 languages

Choose a protocol, browser role and language. In client mode the page uses
WebSocket signaling to reach the Node Echo service. In server mode a
JavaScript client on the same page calls the selected language's service.
The two browser peers exchange SDP locally and send messages over a real
WebRTC DataChannel. Both protocols exercise unary, server
streaming, client streaming and bidirectional streaming.

In the public checkout, the compiled clients ship under `browser-test/`.
Install the local Python, Ruby and PHP Wasm engines and start the demo.

    npm ci --prefix browser-test --ignore-scripts
    node examples/browser/server.mjs

Visit <http://localhost:8080/>. Worker examples need a secure origin
and cross-origin isolation. This server sets the required COOP and COEP
headers. On another device use HTTPS.

The public Docker Compose profile includes signaling and installs the
browser dependencies in the container.

    docker compose --profile browser-examples up