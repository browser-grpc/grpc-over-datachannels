# Ruby/WASI and the generated Echo service run in the worker.
require "js"
require "stringio"
require_relative "echo_client_stdio"
require_relative "echo_service"

class WorkerTransport < Grpcdc::Transport
  def send(frame)
    JS.global.call(:dcSend, [frame].pack("m0"))
  end

  def recv_inline(timeout)
    data = JS.global.call(:dcReceive, timeout ? timeout * 1000 : -1).to_s
    raise EOFError if data == "closed"
    return nil if data == "timeout"
    data.unpack1("m0")
  end
end

transport = WorkerTransport.new
if JS.global[:role].to_s == "server"
  server = Grpcdc::Server.new
  EchoGrpcDc.register_echo_server(server, EchoService.new)
  endpoint = server.serve_transport(transport)
  JS.global.call(:dcReady)
  endpoint.run_inline
else
  $stderr = StringIO.new
  exercise(transport)
  JS.global[:summary] = $stderr.string
end
