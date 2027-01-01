using System;
using Shapes;

public static class Program {
    static Outer Build() {
        var m = new Outer();
        m.Inner = new Inner { V = "x", N = -3 };
        m.Hue = Hue.RED;
        m.Nums = new System.Collections.Generic.List<int> { 1, -2, 300 };
        m.ByName = new System.Collections.Generic.Dictionary<string, Inner> {
            ["b"] = new Inner { V = "second" },
            ["a"] = new Inner { V = "first", N = 9 },
        };
        m.S = "picked";
        m.Blob = new byte[] { 1, 2, 3 };
        m.Names = new System.Collections.Generic.List<string> { "n1", "n2" };
        m.Inners = new System.Collections.Generic.List<Inner> {
            new Inner { V = "i1" }, new Inner { V = "i2" }, new Inner { V = "i3" } };
        m.ById = new System.Collections.Generic.Dictionary<int, string> {
            [7] = "seven", [2] = "two" };
        m.Score = 3.5;
        m.Ratio = 0.25f;
        m.Flag = true;
        m.Stamp = 123456789UL;
        m.Delta = -77;
        return m;
    }

    static P2 BuildP2() {
        var m = new P2();
        m.Name = "req";
        m.Count = 42;
        m.Greeting = "hi";
        m.Enabled = false;
        m.Ratio = 2.5;
        m.Nums = new System.Collections.Generic.List<int> { 5, -6 };
        m.ExtNote = "note!";
        return m;
    }

    static string Hex(byte[] b) {
        var sb = new System.Text.StringBuilder();
        foreach (var x in b) sb.Append(x.ToString("x2"));
        return sb.ToString();
    }

    static void CheckProtobuf<T>(string path) where T : Grpcdc.IMarshaler, Grpcdc.IUnmarshaler, new() {
#if GRPC_DC_WORKER
        var lines = path.Split('\n', StringSplitOptions.RemoveEmptyEntries);
#else
        var lines = System.IO.File.ReadLines(path);
#endif
        foreach (string line in lines) {
            var test = line.Split(' ');
            var message = new T();
            var bytes = Convert.FromHexString(test[0]);
            try {
                message.UnmarshalDc(bytes);
            } catch (ArgumentException) when (test[1] == "-") {
                continue;
            }
            if (test[1] == "-" || !message.MarshalDc().AsSpan().SequenceEqual(Convert.FromHexString(test[1])))
                throw new Exception($"protobuf round trip failed for {bytes.Length} bytes");
        }
    }

    public static int Main(string[] args) {
#if GRPC_DC_WORKER
        WorkerControl.Install();
#else
        if (Environment.GetEnvironmentVariable("GRPC_DC_CORPUS_LINKED") == "1") Grpcdc.RustControl.Install();
#endif
        CheckProtobuf<Inner>(args[2]);
        CheckProtobuf<WireSample>(args[3]);
        var goldenHex = args[0];
        var golden = new byte[goldenHex.Length / 2];
        for (var i = 0; i < golden.Length; i++)
            golden[i] = Convert.ToByte(goldenHex.Substring(2 * i, 2), 16);
        var got = OuterStruct.Marshal(Build());
        if (Hex(got) != goldenHex) {
            Console.WriteLine("MARSHAL_MISMATCH\n got " + Hex(got) + "\nwant " + goldenHex);
            return 1;
        }
        var back = OuterStruct.Unmarshal(golden);
        if (Hex(OuterStruct.Marshal(back)) != goldenHex) {
            Console.WriteLine("ROUNDTRIP_MISMATCH");
            return 1;
        }
        var golden2Hex = args[1];
        var golden2 = new byte[golden2Hex.Length / 2];
        for (var i = 0; i < golden2.Length; i++)
            golden2[i] = Convert.ToByte(golden2Hex.Substring(2 * i, 2), 16);
        var got2 = P2Struct.Marshal(BuildP2());
        if (Hex(got2) != golden2Hex) {
            Console.WriteLine("MARSHAL2_MISMATCH\n got " + Hex(got2) + "\nwant " + golden2Hex);
            return 1;
        }
        var back2 = P2Struct.Unmarshal(golden2);
        if (Hex(P2Struct.Marshal(back2)) != golden2Hex) {
            Console.WriteLine("ROUNDTRIP2_MISMATCH");
            return 1;
        }
        Console.WriteLine("DECODE_OK");
        return 0;
    }
}
