package grpcdc

import (
	"context"
	"testing"
	"time"
)

func TestInboundCancellationWakesIdleHandler(t *testing.T) {
	for _, reason := range []string{"reset", "close", "deadline"} {
		t.Run(reason, func(t *testing.T) {
			a, b := MemoryTransportPair()
			ep := NewEndpoint(a, false)
			defer ep.Close()
			entered := make(chan struct{})
			result := make(chan Code, 1)
			release := make(chan struct{})
			defer close(release)
			ep.SetDispatcher(func(ctx context.Context, _ Headers, in *streamInput, _ *responseSink) *StatusError {
				close(entered)
				if reason == "deadline" {
					_, err := (&RequestStream{in: in}).RecvRaw()
					result <- Status(err).Code
				} else {
					select {
					case <-ctx.Done():
						result <- Status(callContextError(ctx)).Code
					case <-release:
					}
				}
				return nil
			})
			ep.Start()
			md := map[string]string{}
			if reason == "deadline" {
				md["grpc-timeout"] = "20m"
			}
			path := "/test/idle"
			frame, err := headersFrame(1, &path, md)
			if err != nil {
				t.Fatal(err)
			}
			if err := b.Send(frame); err != nil {
				t.Fatal(err)
			}
			select {
			case <-entered:
			case <-time.After(time.Second):
				t.Fatal("handler did not start")
			}
			want := CodeCancelled
			switch reason {
			case "reset":
				for _, kind := range []FrameType{FrameRst, FrameRst, FrameTrailers} {
					f, err := statusFrame(kind, 1, NewStatus(CodeCancelled, "done"))
					if err != nil {
						t.Fatal(err)
					}
					if err := b.Send(f); err != nil {
						t.Fatal(err)
					}
				}
			case "close":
				ep.Close()
			case "deadline":
				want = CodeDeadlineExceeded
			}
			select {
			case got := <-result:
				if got != want {
					t.Fatalf("got %v, want %v", got, want)
				}
			case <-time.After(time.Second):
				t.Fatal("idle handler still blocked")
			}
		})
	}
}
