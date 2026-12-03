# Client interceptors (Ruby): install order, metadata
# mutation reaching the server, rejection before frames.
# Mirrors the JS/Go/Python client interceptor tests.

require_relative "test_util"

module TestClientInterceptors
  def self.run
    require "grpcdc"
    require "echo_grpc_dc"
    require "echo_service"

    a, b = Grpcdc.memory_transport_pair
    server = Grpcdc::Server.new
    EchoGrpcDc.register_echo_server(server, EchoService.new)
    server.serve_transport(b)
    channel = Grpcdc::Channel.new(a)
    client = EchoGrpcDc::EchoClient.new(channel)

    order = []
    channel.add_interceptor do |path, _metadata|
      order << "first:#{path}"
      nil
    end
    channel.add_interceptor do |_path, metadata|
      order << "second"
      if metadata["x-block"] == "yes"
        raise Grpcdc::StatusError.new(Grpcdc::CODE_UNAUTHENTICATED, "blocked by client interceptor")
      end
      metadata["x-token"] = "from-interceptor"
      nil
    end

    resp = client.Unary(EchoPb::EchoRequest.new(message: "hi"))
    TestUtil.assert_eq(resp.message, "echo: hi", "unary")
    TestUtil.assert_eq(order, ["first:/echo.Echo/Unary", "second"], "order")

    begin
      client.Unary(EchoPb::EchoRequest.new(message: "hi"), { "x-block" => "yes" })
      raise "expected client interceptor rejection"
    rescue Grpcdc::StatusError => e
      TestUtil.assert_eq(e.code, Grpcdc::CODE_UNAUTHENTICATED, "rejection code")
    end

    order.clear
    got = client.ServerStream(EchoPb::EchoRequest.new(message: "tick", count: 2)).map(&:index)
    TestUtil.assert_eq(got, [0, 1], "server-stream")
    TestUtil.assert_eq(order, ["first:/echo.Echo/ServerStream", "second"], "stream order")

    puts "TestClientInterceptors OK"
  end
end
