# dc-connect mux parity for the Ruby Fiddle shim: the
# same conversation as the Rust/Go/Python/JS mux tests.
# Env-gated on GRPC_DC_CONNECT_LIB; skipped otherwise.

require_relative "test_util"

module TestConnectMux
  def self.run
    lib = ENV["GRPC_DC_CONNECT_LIB"]
    if lib.nil? || lib.empty?
      puts "TestConnectMux SKIP (GRPC_DC_CONNECT_LIB not set)"
      return
    end
    require "grpcdc/connectmux"

    mux = Grpcdc::ConnectMux
    client = mux::Mux.new(client_side: true)
    server = mux::Mux.new(client_side: false)
    begin
      stream, frame = client.open_stream("/eliza.v1.ElizaService/Chat", kind: "streaming")
      TestUtil.assert_eq(stream, 1, "stream id")
      ev = server.on_message(frame)
      TestUtil.assert_eq(ev.kind, :headers, "headers kind")
      TestUtil.check(ev.payload.include?("ElizaService/Chat"), "headers path")

      ev = server.on_message(client.data(stream, "hello"))
      TestUtil.assert_eq(ev.kind, :data, "data kind")
      TestUtil.assert_eq(ev.payload, "hello", "data payload")

      ev = server.on_message(client.half_close(stream))
      TestUtil.assert_eq(ev.kind, :end, "half-close kind")

      ev = client.on_message(server.data(stream, "reply"))
      TestUtil.assert_eq(ev.payload, "reply", "reply payload")

      ev = client.on_message(server.end(stream, "{}"))
      TestUtil.assert_eq(ev.kind, :end, "end kind")

      TestUtil.assert_eq(mux.code_string(3), "invalid_argument", "code_string")
      TestUtil.assert_eq(mux.code_from_string("unavailable"), 14, "code_from_string")
      TestUtil.assert_eq(mux.code_http_status(5), 404, "code_http_status")
      puts "TestConnectMux OK"
    ensure
      client.close
      server.close
    end
  end
end

# Reversed differential (Ruby): a mux client talks to a
# GENERATED grpc-dc Echo server served by
# ConnectMux.serve. The same Server also serves gRPC-DC
# on a second transport (dual registration). Client frames
# come from the Rust-core ConnectMux shim.
module TestConnectServer
  def self.run
    lib = ENV["GRPC_DC_CONNECT_LIB"]
    if lib.nil? || lib.empty?
      puts "TestConnectServer SKIP (GRPC_DC_CONNECT_LIB not set)"
      return
    end
    require "grpcdc"
    require "grpcdc/connectmux"
    require "echo_grpc_dc"
    require "echo_service"

    mux = Grpcdc::ConnectMux
    server = Grpcdc::Server.new
    EchoGrpcDc.register_echo_server(server, EchoService.new)

    # Dual registration: gRPC-DC endpoint on its own pair.
    ga, gb = Grpcdc.memory_transport_pair
    server.serve_transport(gb)
    grpc_client = EchoGrpcDc::EchoClient.new(Grpcdc::Channel.new(ga))
    resp = grpc_client.Unary(EchoPb::EchoRequest.new(message: "hello"))
    TestUtil.assert_eq(resp.message, "echo: hello", "grpc side unary")

    a, b = Grpcdc.memory_transport_pair
    Thread.new { mux.serve(server, b) }

    client = mux::Mux.new(client_side: true)
    events = Queue.new
    Thread.new do
      loop do
        begin
          frame = a.recv
        rescue EOFError
          break
        end
        events << client.on_message(frame)
      end
    end

    open_collect = lambda do |path, payloads|
      stream, frame = client.open_stream(path, kind: "streaming")
      a.send(frame)
      payloads.each { |p| a.send(client.data(stream, p)) }
      a.send(client.half_close(stream))
      out = []
      loop do
        ev = events.pop
        next if ev.stream != stream

        case ev.kind
        when :data
          r = EchoPb::EchoResponse.new
          r.unmarshal_dc(ev.payload)
          out << r
        when :end
          break [out, ev.payload]
        when :reset
          raise "stream reset: #{ev.payload.inspect}"
        end
      end
    end

    out, end_json = open_collect.call(
      "/echo.Echo/Unary", [EchoPb::EchoRequest.new(message: "hello").marshal_dc])
    TestUtil.assert_eq(out.map(&:message), ["echo: hello"], "connect unary")
    TestUtil.assert_eq(end_json, "{}", "connect unary end")

    out, end_json = open_collect.call(
      "/echo.Echo/Unary", [EchoPb::EchoRequest.new(message: "fail").marshal_dc])
    TestUtil.assert_eq(out, [], "connect error no data")
    doc = JSON.parse(end_json)
    TestUtil.assert_eq(doc["error"]["code"], "invalid_argument", "connect error code")
    TestUtil.assert_eq(doc["error"]["message"], "asked to fail", "connect error message")

    out, = open_collect.call(
      "/echo.Echo/ServerStream",
      [EchoPb::EchoRequest.new(message: "tick", count: 3).marshal_dc])
    TestUtil.assert_eq(out.map(&:index), [0, 1, 2], "connect server-stream")

    out, = open_collect.call(
      "/echo.Echo/ClientStream",
      %w[a b c].map { |p| EchoPb::EchoRequest.new(message: p).marshal_dc })
    TestUtil.assert_eq(out.map(&:message), ["a+b+c"], "connect client-stream")

    out, = open_collect.call(
      "/echo.Echo/Bidi",
      %w[x y].map { |p| EchoPb::EchoRequest.new(message: p).marshal_dc })
    TestUtil.assert_eq(out.map(&:message), %w[x y], "connect bidi")

    _, end_json = open_collect.call("/echo.Echo/Nope", [])
    TestUtil.assert_eq(JSON.parse(end_json)["error"]["code"], "unimplemented", "unknown method")

    client.close
    puts "TestConnectServer OK"
  end
end
