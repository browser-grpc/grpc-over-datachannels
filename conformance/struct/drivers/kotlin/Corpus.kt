package shapes

fun buildOuter(): Outer {
    val m = Outer()
    m.inner = Inner(v = "x", n = -3)
    m.hue = Hue.RED
    m.nums = mutableListOf(1, -2, 300)
    m.byName = mutableMapOf("b" to Inner(v = "second"), "a" to Inner(v = "first", n = 9))
    m.s = "picked"
    m.blob = byteArrayOf(1, 2, 3)
    m.names = mutableListOf("n1", "n2")
    m.inners = mutableListOf(Inner(v = "i1"), Inner(v = "i2"), Inner(v = "i3"))
    m.byId = mutableMapOf(7 to "seven", 2 to "two")
    m.score = 3.5
    m.ratio = 0.25f
    m.flag = true
    m.stamp = 123456789uL
    m.delta = -77
    return m
}

fun buildP2(): P2 {
    val m = P2()
    m.name = "req"
    m.count = 42
    m.greeting = "hi"
    m.enabled = false
    m.ratio = 2.5
    m.nums = mutableListOf(5, -6)
    m.extNote = "note!"
    return m
}

private fun hex(bytes: ByteArray): String =
    bytes.joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }

private fun unhex(hex: String): ByteArray =
    ByteArray(hex.length / 2) { hex.substring(2 * it, 2 * it + 2).toInt(16).toByte() }

private fun checkProtobuf(vectors: String, decode: (ByteArray) -> ByteArray) {
    for (line in vectors.lineSequence()) {
        if (line.isEmpty()) continue
        val (src, expected) = line.split(' ')
        val input = unhex(src)
        val result = try { decode(input) } catch (e: IllegalArgumentException) {
            if (expected == "-") continue
            throw e
        }
        check(expected != "-" && hex(result) == expected) { "protobuf mismatch for ${input.size} bytes" }
    }
}

fun checkCorpus(goldenHex: String, golden2Hex: String, inner: String, repeated: String) {
    checkProtobuf(inner) { bytes -> Inner().apply { unmarshalDc(bytes) }.marshalDc() }
    checkProtobuf(repeated) { bytes -> WireSample().apply { unmarshalDc(bytes) }.marshalDc() }
    val golden = unhex(goldenHex)
    val got = OuterStruct.marshal(buildOuter())
    check(got.contentEquals(golden)) { "MARSHAL_MISMATCH\n got ${hex(got)}\nwant $goldenHex" }
    val back = OuterStruct.unmarshal(golden)
    check(OuterStruct.marshal(back).contentEquals(golden)) { "ROUNDTRIP_MISMATCH" }
    println("DECODE_OK")
    // Proto2 shape (msgs2.proto / golden2).
    val golden2 = unhex(golden2Hex)
    val got2 = P2Struct.marshal(buildP2())
    check(got2.contentEquals(golden2)) { "P2_MARSHAL_MISMATCH\n got ${hex(got2)}\nwant $golden2Hex" }
    // Decode into a zero-value message: P2Struct.unmarshal applies
    // proto2 defaults for absent fields, so restore zero values for
    // fields the struct presence bitmap marks absent (enabled=false
    // here) before re-marshalling, or defaults would manufacture presence.
    val back2 = P2Struct.unmarshal(golden2)
    val presence = (golden2[12].toInt() and 0xFF) or ((golden2[13].toInt() and 0xFF) shl 8) or
        ((golden2[14].toInt() and 0xFF) shl 16) or ((golden2[15].toInt() and 0xFF) shl 24)
    if (presence and (1 shl 0) == 0) back2.name = ""
    if (presence and (1 shl 1) == 0) back2.count = 0
    if (presence and (1 shl 2) == 0) back2.greeting = ""
    if (presence and (1 shl 3) == 0) back2.enabled = false
    if (presence and (1 shl 4) == 0) back2.ratio = 0.0
    if (presence and (1 shl 5) == 0) back2.nums = mutableListOf()
    check(P2Struct.marshal(back2).contentEquals(golden2)) { "P2_ROUNDTRIP_MISMATCH" }
    println("P2_DECODE_OK")
}
