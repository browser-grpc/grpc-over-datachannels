using System.Runtime.InteropServices.JavaScript;
using Grpcdc;

internal static partial class WorkerControl
{
    [JSImport("linked", "rpc")] private static partial bool Linked();
    [JSImport("control", "rpc")] private static partial string Control(string op, string text, int a, int b, int c);

    internal static void Install()
    {
        if (Linked()) RustControl.Install(Control);
    }
}
