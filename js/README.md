# grpc-dc for JavaScript

Install with `npm install grpc-dc`. [Project home](https://browser-grpc.github.io/grpc-over-datachannels/) · [Guide](https://browser-grpc.github.io/grpc-over-datachannels/grpc-in-browser/) · [Generate bindings](https://browser-grpc.github.io/grpc-over-datachannels/app/)

Start here if you are new to the project. The runtime in
this directory is generated, dependency-free, and speaks
the gRPC wire protocol over WebRTC DataChannels.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/js/README.md).

## First run

```sh
    node js/examples/echo_demo.js   # all four method shapes, in-memory pair
    node --test js/test/echo.test.js
```

## Use it in your project

npm install grpc-dc — or copy this directory; there are no dependencies. The root and all public subpaths include generated TypeScript declarations. Load the optional Rust/WASM backend with `grpc-dc/rust`.

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-js="$PWD/bin/protoc-gen-grpc-dc-js" \
           --grpc-dc-js_out=out -I proto proto/echo.proto

Or generate in the browser and download the zip:
https://browser-grpc.github.io/grpc-over-datachannels/app/

## Where things live

- Runtime: this directory (see its generated sources).
- Worked example: `examples/` (Echo in every method shape).
- Tests and shared behavior scenarios are indexed below.
- Test and example index: [`TESTS.md`](TESTS.md) — every suite and example here, plus shared matrix coverage.

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
