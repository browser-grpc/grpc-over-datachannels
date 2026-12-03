#include <memory>
#include <string>
#include <vector>

#include "examples/echo_grpc_dc.hpp"
#include "examples/echo_messages.hpp"
#include "examples/echo_service_impl.hpp"
#include "grpcdc/channel.hpp"
#include "grpcdc/memory_transport.hpp"
#include "grpcdc/server.hpp"
#include "tests/test_util.hpp"

namespace tests {
namespace {

echo::EchoRequest SReq(const std::string& message, std::int32_t count) {
  echo::EchoRequest r;
  r.message = message;
  r.count = count;
  return r;
}

}  // namespace

/// Client interceptors (C++): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
void TestClientInterceptors() {
  auto pair = grpcdc::MemoryTransportPair();
  auto server = std::make_shared<grpcdc::Server>();
  static echo::EchoServiceImpl impl;
  echo::EchoGrpcDc::RegisterEchoServer(*server, impl);
  server->ServeTransport(pair.second);
  auto channel = std::make_shared<grpcdc::Channel>(pair.first);
  echo::EchoGrpcDc::EchoClient client(channel);

  std::vector<std::string> order;
  channel->AddInterceptor([&order](const std::string& path, grpcdc::Metadata&) {
    order.push_back("first:" + path);
  });
  channel->AddInterceptor([&order](const std::string&, grpcdc::Metadata& md) {
    order.push_back("second");
    auto it = md.find("x-block");
    if (it != md.end() && it->second == "yes") {
      throw grpcdc::StatusException(grpcdc::wire::kCodeUnauthenticated,
                                    "blocked by client interceptor");
    }
    md["x-token"] = "from-interceptor";
  });

  auto unary = client.Unary(SReq("hello", 0));
  Check(unary.message == "echo: hello", "unary");
  Check(order == std::vector<std::string>({"first:/echo.Echo/Unary", "second"}),
        "order");

  grpcdc::Metadata block_md;
  block_md["x-block"] = "yes";
  try {
    client.Unary(SReq("hello", 0), &block_md);
    Check(false, "expected client interceptor rejection");
  } catch (const grpcdc::StatusException& e) {
    Check(e.code() == grpcdc::wire::kCodeUnauthenticated, "rejection code");
    Check(e.message() == "blocked by client interceptor", "rejection message");
  }

  order.clear();
  auto stream = client.ServerStream(SReq("tick", 2));
  int n = 0;
  while (true) {
    try {
      stream.Recv();
    } catch (const grpcdc::EndOfStream&) {
      break;
    }
    n++;
  }
  Check(n == 2, "server-stream count");
  Check(order == std::vector<std::string>({"first:/echo.Echo/ServerStream", "second"}),
        "stream order");

  std::printf("TestClientInterceptors OK\n");
}

}  // namespace tests
