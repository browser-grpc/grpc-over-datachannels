# connect-dc (Python)

Connect over WebRTC DataChannels — Connect-ES transports and the dc-connect mux runtime (browser + Node), via the grpc-dc runtime (Python).

What this is: generated Connect **client transports and mux shims** — not a Connect handler implementation. To reach an existing Connect backend from browsers/peers, run connect-gateway; for the protocol implementation in-process, use dc-connect. Decision guide: https://github.com/browser-grpc/grpc-over-datachannels/blob/main/CONNECT.md ("Which Connect package do I need?").

Install: `pip install connect-dc`. The grpc-dc dependency provides the mux shim. The native core library (libdc_connect) ships with the dc-connect release binaries.

## Support

If this project saves you time, Bitcoin tips help keep it maintained — gratefully accepted at [bc1qxmuahw98un4e5j84we4yptxncsy83c4pcx3dln](bitcoin:bc1qxmuahw98un4e5j84we4yptxncsy83c4pcx3dln).
