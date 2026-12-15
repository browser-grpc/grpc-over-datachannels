package echo

import (
	"bytes"
	"testing"
)

func FuzzEchoRequestCodec(f *testing.F) {
	f.Add([]byte{10, 2, 'h', 'i', 16, 2})
	f.Add([]byte{10, 0x80})
	f.Add([]byte{10, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1})
	f.Add([]byte{16, 255, 255, 255, 255, 255, 255, 255, 255, 255, 2})
	f.Fuzz(func(t *testing.T, wire []byte) {
		var msg, again EchoRequest
		if msg.UnmarshalDC(wire) != nil {
			return
		}
		canonical := msg.MarshalDC()
		if err := again.UnmarshalDC(canonical); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(again.MarshalDC(), canonical) {
			t.Fatal("canonical encoding changed after a second round trip")
		}
	})
}

func TestEchoRequestRejectsMalformedLengths(t *testing.T) {
	for _, wire := range [][]byte{
		{10, 5, 'a'},
		{10, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1},
		{16, 255, 255, 255, 255, 255, 255, 255, 255, 255, 2},
	} {
		var msg EchoRequest
		if msg.UnmarshalDC(wire) == nil {
			t.Errorf("accepted malformed wire data %x", wire)
		}
	}
}
