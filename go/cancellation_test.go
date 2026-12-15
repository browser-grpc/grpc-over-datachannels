package grpcdc

import (
	"context"
	"testing"
	"time"
)

func TestCancelledBeforeOpen(t *testing.T) {
	a, b := MemoryTransportPair()
	ch := NewChannel(a)
	defer ch.Endpoint().Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	expired, stop := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer stop()
	for _, tc := range []struct {
		ctx  context.Context
		code Code
	}{{ctx, CodeCancelled}, {expired, CodeDeadlineExceeded}} {
		if _, err := ch.UnaryStream(tc.ctx, "/test", nil, nil); err == nil || Status(err).Code != tc.code {
			t.Fatalf("expected %v, got %v", tc.code, err)
		}
	}
	if n := len(b.(*memoryTransport).in); n != 0 {
		t.Fatalf("sent %d frames for cancelled calls", n)
	}
}

func TestFullQueueShutdown(t *testing.T) {
	for _, action := range []string{"cancel", "close"} {
		t.Run(action, func(t *testing.T) {
			a, _ := MemoryTransportPair()
			ep := NewEndpoint(a, true)
			defer ep.Close()
			id, in := ep.openStream()
			for i := 0; i < cap(in.events); i++ {
				in.deliver(streamEvent{kind: eventData})
			}
			// A delivery already in progress must wake without a reader.
			delivered := make(chan struct{})
			go func() {
				in.deliver(streamEvent{kind: eventData})
				close(delivered)
			}()
			stopped := make(chan struct{})
			go func() {
				if action == "cancel" {
					ep.cancelStream(id)
				} else {
					ep.Close()
				}
				close(stopped)
			}()
			for _, done := range []chan struct{}{stopped, delivered} {
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Fatal("shutdown blocked on a full queue")
				}
			}
			want := CodeCancelled
			if action == "close" {
				want = CodeUnavailable
			}
			stream := ClientStream{ep: ep, id: id, in: in}
			if err := stream.Recv(nil); err == nil || Status(err).Code != want {
				t.Fatalf("expected %v, got %v", want, err)
			}
		})
	}
}

func TestMemoryTransportPeerCloseUnblocksIO(t *testing.T) {
	for _, reverse := range []bool{false, true} {
		left, right := MemoryTransportPair()
		if reverse {
			left, right = right, left
		}
		a, b := left.(*memoryTransport), right.(*memoryTransport)
		for i := 0; i < cap(a.out); i++ {
			if err := a.Send(nil); err != nil {
				t.Fatal(err)
			}
		}
		sent, received := make(chan error, 1), make(chan error, 1)
		go func() { sent <- a.Send(nil) }()
		go func() { _, err := a.Recv(); received <- err }()
		b.Close()
		for _, result := range []chan error{sent, received} {
			select {
			case err := <-result:
				if err == nil {
					t.Fatal("expected closed transport")
				}
			case <-time.After(time.Second):
				t.Fatal("peer close did not unblock I/O")
			}
		}
		a.Close()
	}
}
