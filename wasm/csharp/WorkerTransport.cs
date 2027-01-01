using System.Runtime.InteropServices.JavaScript;
using Grpcdc;

internal partial class WorkerTransport : IWorkerTransport
{
    public WorkerTransport() => WorkerControl.Install();

    [JSImport("isServer", "rpc")] internal static partial bool IsServer();
    [JSImport("ready", "rpc")] internal static partial void Ready();
    [JSImport("sleep", "rpc")] internal static partial void Sleep(int millis);
    [JSImport("done", "rpc")] internal static partial void Done(string text);
    [JSImport("send", "rpc")] private static partial void SendFrame(string frame);
    [JSImport("receive", "rpc")] private static partial string Receive(int millis);

    public void Send(byte[] data) => SendFrame(Convert.ToBase64String(data));
    public byte[] Recv() => Recv(-1);

    public byte[] Recv(int timeoutMillis)
    {
        string frame = Receive(timeoutMillis);
        if (frame == "closed") throw new EndOfStreamException();
        return frame == "timeout" ? null : Convert.FromBase64String(frame);
    }
}
