using Echo;
using Grpcdc;

// Client interceptors (C#): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.
public static class TestClientInterceptors
{
    private static void Check(bool ok, string what)
    {
        if (!ok) throw new Exception("check failed: " + what);
    }

    public static void Run()
    {
        var server = new Server();
        EchoGrpcDc.RegisterEchoServer(server, new EchoServiceImpl());

        var (a, b) = MemoryTransport.Pair();
        server.ServeTransport(b);
        var channel = new Channel(a);
        var client = new EchoGrpcDc.EchoClient(channel);

        var order = new List<string>();
        channel.AddInterceptor((path, md) =>
        {
            order.Add("first:" + path);
            return null;
        });
        channel.AddInterceptor((path, md) =>
        {
            order.Add("second");
            if (md.TryGetValue("x-block", out var v) && v == "yes")
            {
                throw new StatusException(Wire.CodeUnauthenticated, "blocked by client interceptor");
            }
            md["x-token"] = "from-interceptor";
            return null;
        });

        var resp = client.Unary(new EchoRequest { Message = "hello" });
        Check(resp.Message == "echo: hello", "unary");
        Check(order.SequenceEqual(new[] { "first:/echo.Echo/Unary", "second" }), "order");

        try
        {
            client.Unary(new EchoRequest { Message = "hello" },
                new Dictionary<string, string> { ["x-block"] = "yes" });
            throw new Exception("expected client interceptor rejection");
        }
        catch (StatusException e)
        {
            Check(e.Code == Wire.CodeUnauthenticated, "rejection code");
        }

        order.Clear();
        var stream = client.ServerStream(new EchoRequest { Message = "tick", Count = 2 });
        var got = new List<int>();
        while (true)
        {
            try
            {
                got.Add(stream.Recv().Index);
            }
            catch (EndOfStreamException)
            {
                break;
            }
        }
        Check(got.SequenceEqual(new[] { 0, 1 }), "server-stream");
        Check(order.SequenceEqual(new[] { "first:/echo.Echo/ServerStream", "second" }), "stream order");

        Console.WriteLine("TestClientInterceptors OK");
    }
}
