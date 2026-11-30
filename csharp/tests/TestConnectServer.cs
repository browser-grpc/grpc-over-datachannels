using System.Collections.Concurrent;
using System.Text;
using Echo;
using Grpcdc;

// Reversed differential (C#): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Env-gated on GRPC_DC_CONNECT_LIB; skipped otherwise.
public static class TestConnectServer
{
    private static void Check(bool ok, string what)
    {
        if (!ok) throw new Exception("check failed: " + what);
    }

    public static void Run()
    {
        var lib = Environment.GetEnvironmentVariable("GRPC_DC_CONNECT_LIB");
        if (string.IsNullOrEmpty(lib))
        {
            Console.WriteLine("TestConnectServer SKIP (GRPC_DC_CONNECT_LIB not set)");
            return;
        }

        var server = new Server();
        EchoGrpcDc.RegisterEchoServer(server, new EchoServiceImpl());

        // Dual registration: gRPC-DC endpoint on its own pair.
        var (ga, gb) = MemoryTransport.Pair();
        server.ServeTransport(gb);
        var grpcClient = new EchoGrpcDc.EchoClient(new Channel(ga));
        var grpcResp = grpcClient.Unary(new EchoRequest { Message = "hello" });
        Check(grpcResp.Message == "echo: hello", "grpc side unary: " + grpcResp.Message);

        var (a, b) = MemoryTransport.Pair();
        var muxServer = new ConnectMuxServer(server, b);
        var serverThread = new Thread(() =>
        {
            try
            {
                muxServer.Serve();
            }
            catch (Exception)
            {
                // Transport closed at teardown.
            }
        })
        { IsBackground = true };
        serverThread.Start();

        using var client = new ConnectMux(clientSide: true);
        var events = new BlockingCollection<ConnectMuxEvent>();
        var reader = new Thread(() =>
        {
            try
            {
                while (true)
                {
                    events.Add(client.OnMessage(a.Recv()));
                }
            }
            catch (Exception)
            {
                // Transport closed at teardown.
            }
        })
        { IsBackground = true };
        reader.Start();

        (List<EchoResponse> Out, string End) Collect(string path, List<EchoRequest> requests)
        {
            var (stream, frame) = client.OpenStream(path, "streaming");
            a.Send(frame);
            foreach (var req in requests)
            {
                a.Send(client.Data(stream, req.MarshalDc()));
            }
            a.Send(client.HalfClose(stream));
            var outList = new List<EchoResponse>();
            while (true)
            {
                if (!events.TryTake(out ConnectMuxEvent ev, TimeSpan.FromSeconds(15)))
                {
                    throw new Exception("timed out collecting " + path);
                }
                if (ev.Stream != stream) continue;
                switch (ev.Kind)
                {
                    case "data":
                        var resp = new EchoResponse();
                        resp.UnmarshalDc(ev.Payload);
                        outList.Add(resp);
                        break;
                    case "end":
                        return (outList, Encoding.UTF8.GetString(ev.Payload));
                    case "reset":
                        throw new Exception("stream reset: " + Encoding.UTF8.GetString(ev.Payload));
                    default:
                        break;
                }
            }
        }

        EchoRequest Req(string m, int c = 0) => new EchoRequest { Message = m, Count = c };

        var (outList, end) = Collect("/echo.Echo/Unary", new List<EchoRequest> { Req("hello") });
        Check(outList.Count == 1 && outList[0].Message == "echo: hello", "connect unary");
        Check(end == "{}", "connect unary end: " + end);

        (outList, end) = Collect("/echo.Echo/Unary", new List<EchoRequest> { Req("fail") });
        Check(outList.Count == 0, "connect error no data");
        Check(end.Contains("\"code\":\"invalid_argument\""), "connect error code: " + end);
        Check(end.Contains("asked to fail"), "connect error message: " + end);

        (outList, end) = Collect("/echo.Echo/ServerStream", new List<EchoRequest> { Req("tick", 3) });
        Check(outList.Select(r => r.Index).SequenceEqual(new[] { 0, 1, 2 }), "connect server-stream");

        (outList, end) = Collect("/echo.Echo/ClientStream",
            new List<EchoRequest> { Req("a"), Req("b"), Req("c") });
        Check(outList.Count == 1 && outList[0].Message == "a+b+c" && outList[0].Index == 3,
            "connect client-stream");

        (outList, end) = Collect("/echo.Echo/Bidi",
            new List<EchoRequest> { Req("x"), Req("y") });
        Check(outList.Select(r => r.Message).SequenceEqual(new[] { "x", "y" }), "connect bidi");

        (outList, end) = Collect("/echo.Echo/Nope", new List<EchoRequest>());
        Check(end.Contains("\"code\":\"unimplemented\""), "unknown method: " + end);

        Console.WriteLine("TestConnectServer OK");
    }
}
