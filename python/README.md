# grpc-dc for Python

Install with `pip install grpc-dc`. [Project home](https://browser-grpc.github.io/grpc-over-datachannels/) · [Guide](https://browser-grpc.github.io/grpc-over-datachannels/examples/python/) · [Generate bindings](https://browser-grpc.github.io/grpc-over-datachannels/app/)

Start here if you are new to the project. The runtime in
this directory is generated, dependency-free, and speaks
the gRPC wire protocol over WebRTC DataChannels.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/python/README.md).

## First run

```sh
    cd python && python3 -m unittest tests.test_echo -v
```

## Use it in your project

pip users: `pip install ./python` installs the `grpcdc` package from this tree (pyproject.toml included, no dependencies).

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-python="$PWD/bin/protoc-gen-grpc-dc-python" \
           --grpc-dc-python_out=out -I proto proto/echo.proto

Or generate in the browser and download the zip:
https://browser-grpc.github.io/grpc-over-datachannels/app/

## Where things live

- Runtime: this directory (see its generated sources).
- Worked example: `examples/` (Echo in every method shape).
- Tests and shared behavior scenarios are indexed below.
- Test and example index: [`TESTS.md`](TESTS.md) — every suite and example here, plus shared matrix coverage.

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
