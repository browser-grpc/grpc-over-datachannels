# connect-dc (JavaScript)

Connect over WebRTC DataChannels — Connect-ES transports and the dc-connect mux runtime (browser + Node), via the grpc-dc runtime.

What this is: generated Connect **client transports and mux shims** — not a Connect handler implementation. To reach an existing Connect backend from browsers/peers, run connect-gateway; for the protocol implementation in-process, use dc-connect. Decision guide: https://github.com/browser-grpc/grpc-over-datachannels/blob/main/CONNECT.md ("Which Connect package do I need?").

Install: `npm install connect-dc` (depends on `grpc-dc`).
