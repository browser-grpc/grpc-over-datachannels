#if canImport(Foundation)
import Foundation
#endif

func buildOuter() -> Outer {
    let m = Outer()
    m.inner = Inner("x", -3)
    m.hue = Hue.RED
    m.nums = [1, -2, 300]
    m.byName = ["b": Inner("second"), "a": Inner("first", 9)]
    m.s = "picked"
    m.blob = [1, 2, 3]
    m.names = ["n1", "n2"]
    m.inners = [Inner("i1"), Inner("i2"), Inner("i3")]
    m.byId = [7: "seven", 2: "two"]
    m.score = 3.5
    m.ratio = 0.25
    m.flag = true
    m.stamp = 123456789
    m.delta = -77
    return m
}

func buildP2() -> P2 {
    let m = P2()
    m.name = "req"
    m.count = 42
    m.greeting = "hi"
    m.enabled = false
    m.ratio = 2.5
    m.nums = [5, -6]
    m.extNote = "note!"
    return m
}

func unhex(_ s: String) -> [UInt8] {
    var out: [UInt8] = []
    var idx = s.startIndex
    while idx < s.endIndex {
        let nxt = s.index(idx, offsetBy: 2)
        out.append(UInt8(s[idx..<nxt], radix: 16)!)
        idx = nxt
    }
    return out
}

func checkProtobuf<T: Marshaler & Unmarshaler>(_ text: String, _ make: () -> T) throws {
    for (index, line) in text.split(separator: "\n").enumerated() {
        let parts = line.split(separator: " ")
        let input = unhex(String(parts[0]))
        let message = make()
        do {
            try message.UnmarshalDcChecked(input)
        } catch {
            guard parts[1] == "-" else { throw error }
            // The legacy, non-throwing method must also tolerate bad input.
            make().UnmarshalDc(input)
            continue
        }
        precondition(parts[1] != "-" && message.MarshalDc() == unhex(String(parts[1])),
                     "protobuf vector \(index + 1)")
    }
}

func runCorpus(_ first: String, _ second: String, _ fixed: Bool,
               _ inner: String, _ repeated: String) throws {
    try checkProtobuf(inner) { Inner() }
    try checkProtobuf(repeated) { WireSample() }

    #if CORPUS_RPC
    for payload: [UInt8] in [[0x0a, 1, 0x80], [0x22, 1, 0x80], [0x4a, 1, 0x80]] {
        do {
            try Codec.UnmarshalForCodec(false, payload, Outer())
            fatalError("expected a malformed nested message or map entry to fail the RPC")
        } catch {}
    }
    #endif

    if fixed {
        // Protobuf decoders must accept both packed and unpacked field 3.
        let decoded = Outer()
        decoded.UnmarshalDc([0x1a, 8, 1, 0, 0, 0, 0xfe, 0xff, 0xff, 0xff,
                             0x1d, 0x2c, 1, 0, 0])
        precondition(decoded.nums == [1, -2, 300])
    }

    // Failed decodes must throw before overwriting the previously decoded value.
    let keep = buildOuter()
    do {
        #if CORPUS_RPC
        try Codec.UnmarshalForCodec(true, [68, 67, 83, 49], keep)
        #else
        try keep.UnmarshalStruct([68, 67, 83, 49])
        #endif
        fatalError("truncated DCS1 reached the RPC handler")
    } catch let error as StatusException {
        precondition(error.code == Wire.CodeInvalidArgument && !error.message.isEmpty)
    }
    precondition(keep.inner?.v == "x")
    let empty = Inner()
    try empty.UnmarshalStruct(empty.MarshalStruct())
    precondition(empty.MarshalDc().isEmpty)

    let golden = unhex(first)
    precondition(OuterStruct.Marshal(buildOuter()) == golden, "DCS1 encode mismatch")
    precondition(OuterStruct.Marshal(OuterStruct.Unmarshal(golden)) == golden, "DCS1 round trip mismatch")

    // Proto2 shape (msgs2.proto) with explicit defaults and an extension.
    let golden2 = unhex(second)
    precondition(P2Struct.Marshal(buildP2()) == golden2, "proto2 DCS1 encode mismatch")
    precondition(P2Struct.Marshal(P2Struct.Unmarshal(golden2)) == golden2, "proto2 DCS1 round trip mismatch")
}

#if canImport(Foundation)
let args = CommandLine.arguments
try runCorpus(args[1], args[2], args[3] == "sfixed32",
              String(contentsOfFile: args[4], encoding: .utf8),
              String(contentsOfFile: args[5], encoding: .utf8))
print("DECODE_OK")
#else
// Embedded Swift has no filesystem. The host supplies exactly the same inputs.
@_extern(c, "read_fixture")
func readFixture(_ i: Int, _ bytes: UnsafeMutablePointer<UInt8>?, _ len: Int) -> Int

private func fixture(_ i: Int) -> String {
    let size = readFixture(i, nil, 0)
    var bytes = [UInt8](repeating: 0, count: size)
    let read = bytes.withUnsafeMutableBufferPointer { readFixture(i, $0.baseAddress, size) }
    precondition(read == size)
    return String(decoding: bytes, as: UTF8.self)
}

@_cdecl("run_corpus")
public func run_corpus(_ fixed: Int32) -> Int32 {
    do {
        try runCorpus(fixture(0), fixture(1), fixed != 0, fixture(2), fixture(3))
        return 0
    } catch { return 1 }
}
#endif
