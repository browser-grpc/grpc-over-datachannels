package dcwebrtc

// DC message chunking end-to-end (DcEndpoint.SetChunkMessages):
// a 1 MiB binary message crosses as [0xF0, flags] chunks and
// reassembles whole — the path that lets browser peers (256 KiB
// RTCDataChannel message cap) exchange multi-MB grpc-dc frames.
// Mirrors webrtc/js/test/chunking.test.js.

import (
	"bytes"
	"testing"
	"time"
)

func TestChunkedPeersEchoOneMiB(t *testing.T) {
	// ChannelParams{} is unordered in Go. Test both the actual chunk
	// protocol and the unsplit SCTP fallback on the same FFI adapter.
	t.Run("ordered", func(t *testing.T) {
		echoOneMiB(t, DefaultChannelParams("chunk"))
	})
	t.Run("unordered", func(t *testing.T) {
		echoOneMiB(t, ChannelParams{Label: "unordered", Ordered: false})
	})
}

func echoOneMiB(t *testing.T, params ChannelParams) {
	a, err := NewPeer(PeerOptions{LocalIPs: []string{"127.0.0.1"}, RequirePeerCertificate: true})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := NewPeer(PeerOptions{LocalIPs: []string{"127.0.0.1"}, RequirePeerCertificate: true})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	offer := a.CreateOffer()
	answer, err := b.HandleOffer(offer)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.HandleAnswer(answer); err != nil {
		t.Fatal(err)
	}
	type result struct {
		endpoint *DcEndpoint
		err      error
	}
	results := make(chan result, 2)
	go func() {
		endpoint, err := a.ConnectWithOptions(true)
		results <- result{endpoint, err}
	}()
	go func() {
		endpoint, err := b.ConnectWithOptions(true)
		results <- result{endpoint, err}
	}()
	var endpoints []*DcEndpoint
	for i := 0; i < 2; i++ {
		select {
		case r := <-results:
			if r.err != nil {
				t.Fatalf("connect: %v", r.err)
			}
			endpoints = append(endpoints, r.endpoint)
		case <-time.After(30 * time.Second):
			t.Fatal("connect timed out")
		}
	}
	epA, epB := endpoints[0], endpoints[1]
	epA.SetChunkMessages(true)
	epB.SetChunkMessages(true)

	received := make(chan []byte, 1)
	epB.SetOnChannel(func(channel *DataChannel) {
		channel.OnMessage(func(data []byte, isText bool) {
			if !isText {
				channel.Send(data)
			}
		})
	})
	epA.SetOnChannel(func(channel *DataChannel) {})
	channel := epA.OpenChannel(params)
	channel.OnMessage(func(data []byte, isText bool) {
		if !isText {
			received <- data
		}
	})
	// A repeated byte would mask reordering of whole 64 KiB pieces.
	big := make([]byte, 1024*1024)
	for i := range big {
		big[i] = byte(i % 251)
	}
	if !params.Ordered {
		// This prefix has no special meaning outside the chunk protocol.
		big[0], big[1] = 0xf0, 1
	}
	channel.Send(big)
	select {
	case echoed := <-received:
		if !bytes.Equal(echoed, big) {
			t.Fatalf("echo mismatch: %d bytes", len(echoed))
		}
	case <-time.After(30 * time.Second):
		t.Fatal("no 1 MiB echo within deadline")
	}
}
