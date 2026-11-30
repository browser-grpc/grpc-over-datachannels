using System.Text;
using Grpcdc;

// dc-connect mux parity for the C# P/Invoke shim: the
// same conversation as the Rust/Go/Python/Ruby/JS mux
// tests. Env-gated on GRPC_DC_CONNECT_LIB; skipped
// otherwise.
public static class TestConnectMux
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
            Console.WriteLine("TestConnectMux SKIP (GRPC_DC_CONNECT_LIB not set)");
            return;
        }
        using var client = new ConnectMux(clientSide: true);
        using var server = new ConnectMux(clientSide: false);

        var (stream, frame) = client.OpenStream("/eliza.v1.ElizaService/Chat", "streaming");
        Check(stream == 1, "stream id");
        var ev = server.OnMessage(frame);
        Check(ev.Kind == "headers" && ev.Stream == 1, "headers event");
        Check(Encoding.UTF8.GetString(ev.Payload).Contains("ElizaService/Chat"), "headers path");

        ev = server.OnMessage(client.Data(stream, Encoding.UTF8.GetBytes("hello")));
        Check(ev.Kind == "data" && Encoding.UTF8.GetString(ev.Payload) == "hello", "data event");

        ev = server.OnMessage(client.HalfClose(stream));
        Check(ev.Kind == "end", "half-close kind");

        ev = client.OnMessage(server.Data(stream, Encoding.UTF8.GetBytes("reply")));
        Check(Encoding.UTF8.GetString(ev.Payload) == "reply", "reply payload");

        ev = client.OnMessage(server.End(stream, "{}"));
        Check(ev.Kind == "end", "end kind");

        Check(ConnectMux.CodeString(3) == "invalid_argument", "CodeString");
        Check(ConnectMux.CodeFromString("unavailable") == 14, "CodeFromString");
        Check(ConnectMux.CodeHttpStatus(5) == 404, "CodeHttpStatus");
        Console.WriteLine("TestConnectMux OK");
    }
}
