# connect-dc (Python)

Connect over WebRTC DataChannels — Connect-ES transports and the dc-connect mux runtime (browser + Node), via the grpc-dc runtime (Python).

What this is: generated Connect **client transports and mux shims** — not a Connect handler implementation. To reach an existing Connect backend from browsers/peers, run connect-gateway; for the protocol implementation in-process, use dc-connect. Decision guide: https://github.com/browser-grpc/grpc-over-datachannels/blob/main/CONNECT.md ("Which Connect package do I need?").

Install: `pip install connect-dc`. The native core library (libdc_connect) ships with the dc-connect release binaries.
