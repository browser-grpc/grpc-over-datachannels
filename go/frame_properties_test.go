package grpcdc

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func FuzzFrameCodec(f *testing.F) {
	f.Add(byte(FrameData), uint32(1), []byte{0, 255})
	f.Add(byte(FrameHalfClose), ^uint32(0), []byte{})
	f.Add(byte(FrameRst), uint32(3), []byte(`{"code":1}`))
	f.Fuzz(func(t *testing.T, kind byte, id uint32, payload []byte) {
		if len(payload) > MaxDataPayload {
			return
		}
		types := [...]FrameType{FrameHeaders, FrameData, FrameTrailers, FrameHalfClose, FrameRst}
		typ := types[int(kind)%len(types)]
		encoded, err := EncodeFrame(typ, id, payload)
		if err != nil {
			t.Fatal(err)
		}
		if encoded[0] != byte(typ) || binary.BigEndian.Uint32(encoded[1:]) != id || binary.BigEndian.Uint32(encoded[5:]) != uint32(len(payload)) {
			t.Fatal("invalid frame header")
		}
		got, sid, data, err := DecodeFrame(encoded)
		if err != nil || got != typ || sid != id || !bytes.Equal(payload, data) {
			t.Fatalf("frame round trip: %v", err)
		}
		for _, bad := range [][]byte{encoded[:HeaderLen-1], encoded[:len(encoded)-1]} {
			if _, _, _, err := DecodeFrame(bad); err == nil || Status(err).Code != CodeInvalidArgument {
				t.Fatalf("truncated frame: %v", err)
			}
		}
		encoded[8] ^= 1
		if _, _, _, err := DecodeFrame(encoded); err == nil || Status(err).Code != CodeInvalidArgument {
			t.Fatalf("incorrect payload length: %v", err)
		}
	})
}
