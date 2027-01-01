package protobuf

import (
	"bytes"
	"encoding/binary"
	"testing"
)

// This catches a cgo output pointer escaping once per scalar. The buffer
// is preallocated to isolate the call, including maximum-width varints.
func TestVarintAllocationBudget(t *testing.T) {
	out := make([]byte, 0, 10)
	allocs := testing.AllocsPerRun(100, func() {
		out = AppendVarint(out[:0], ^uint64(0))
		if len(out) != 10 || out[9] != 1 {
			t.Fatal("invalid varint")
		}
	})
	if allocs != 0 {
		t.Fatalf("writing into preallocated storage required %.0f allocations", allocs)
	}
}

func TestSmallVarintBoundary(t *testing.T) {
	for i := uint64(0); i <= 512; i++ {
		want := binary.AppendUvarint([]byte{0x12}, i)
		got := AppendVarint([]byte{0x12}, i)
		if !bytes.Equal(got, want) {
			t.Fatalf("varint %d: got %x, want %x", i, got, want)
		}
		got[1] ^= 1
		if !bytes.Equal(AppendVarint([]byte{0x12}, i), want) {
			t.Fatalf("varint %d aliases caller storage", i)
		}
	}
}
