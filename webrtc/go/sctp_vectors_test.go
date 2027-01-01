package dcwebrtc

import (
	"testing"

	"github.com/browser-grpc/grpc-over-datachannels/webrtc/go/internal/sctptest"
)

func TestSctpVectors(t *testing.T) {
	sctptest.Check(t, "../../fixtures/sctp_vectors.json", func(t *testing.T, stream uint16, unordered bool) sctptest.Exchange {
		client := newSctpAssoc(true)
		server := newSctpAssoc(false)
		var now int64
		exchange := func(to sctpAssoc, packets [][]byte) {
			for _, p := range packets {
				replies, _ := to.HandlePacket(p, now)
				_ = replies
			}
		}
		init := client.Connect(now)
		ack, _ := server.HandlePacket(init, now)
		echo, _ := client.HandlePacket(ack[0], now)
		for _, p := range echo {
			replies, _ := server.HandlePacket(p, now)
			exchange(client, replies)
		}
		if !client.IsEstablished() || !server.IsEstablished() {
			t.Fatal("not established")
		}

		return sctptest.Exchange{
			Send: func(payload []byte) [][]byte {
				return client.SendData(stream, PpidBinary, payload, SendOptions{Unordered: unordered}, now)
			},
			Receive: func(packet []byte) [][]byte {
				_, events := server.HandlePacket(packet, now)
				var data [][]byte
				for _, ev := range events {
					if ev.Type == "data" {
						if ev.Stream != stream {
							t.Fatalf("stream %d, want %d", ev.Stream, stream)
						}
						data = append(data, ev.Payload)
					}
				}
				return data
			},
		}
	})
}
