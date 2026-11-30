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
