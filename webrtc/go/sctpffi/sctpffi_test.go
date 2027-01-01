//go:build !js

package sctpffi

import (
	"testing"

	"github.com/browser-grpc/grpc-over-datachannels/webrtc/go/internal/sctptest"
)

func handshake(t testing.TB, client, server *Association, now uint64) {
	t.Helper()
	init, err := client.Connect(now)
	if err != nil {
		t.Fatal(err)
	}
	replies, _, err := server.HandlePacket(init, now)
	if err != nil {
		t.Fatal(err)
	}
	replies2, _, err := client.HandlePacket(replies[0], now)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range replies2 {
		replies3, _, err := server.HandlePacket(p, now)
		if err != nil {
			t.Fatal(err)
		}
		for _, q := range replies3 {
			if _, _, err := client.HandlePacket(q, now); err != nil {
				t.Fatal(err)
			}
		}
	}
	if !client.Established() || !server.Established() {
		t.Fatal("not established")
	}
}

func TestFFISctpVectors(t *testing.T) {
	sctptest.Check(t, "../../../fixtures/sctp_vectors.json", func(t *testing.T, stream uint16, unordered bool) sctptest.Exchange {
		client, server := NewClient(5000, 5000), NewServer(5000, 5000)
		t.Cleanup(client.Close)
		t.Cleanup(server.Close)
		handshake(t, client, server, 0)
		opts := Reliable
		opts.Unordered = unordered
		var delivered uint64
		t.Cleanup(func() {
			stats, err := server.Stats()
			if err != nil {
				t.Fatal(err)
			}
			if stats[3] < delivered {
				t.Fatalf("chunks_received %d < delivered %d", stats[3], delivered)
			}
		})
		return sctptest.Exchange{
			Send: func(data []byte) [][]byte {
				packets, err := client.SendData(stream, 63, data, opts, 0)
				if err != nil {
					t.Fatal(err)
				}
				return packets
			},
			Receive: func(packet []byte) [][]byte {
				_, events, err := server.HandlePacket(packet, 0)
				if err != nil {
					t.Fatal(err)
				}
				var data [][]byte
				for _, ev := range events {
					if ev.Kind == EventData {
						if ev.Stream != stream {
							t.Fatalf("stream %d, want %d", ev.Stream, stream)
						}
						data = append(data, ev.Payload)
						delivered++
					}
				}
				return data
			},
		}
	})
}
