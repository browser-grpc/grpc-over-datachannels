# Java — grpc-dc runtime

Generated, dependency-free gRPC-over-DataChannels runtime
with Echo stubs, examples, and tests in this directory.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/java/README.md).

## First run (Docker, no toolchain install)

    docker build -f docker/java.Dockerfile -t grpc-dc-java .
    docker run --rm grpc-dc-java

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-java="$PWD/bin/protoc-gen-grpc-dc-java" \
           --grpc-dc-java_out=out -I proto proto/echo.proto

Test and example index: [`TESTS.md`](TESTS.md).

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
