// Eliza oracle server: the official connect-go handler
// for eliza.v1.ElizaService, served over plain Connect
// HTTP. This is the golden peer for the Connect coverage
// program (docs/connect-spike.md): our gateway/transport
// work is tested differentially against this backend,
// never only against our own generated server.
//
// Handler behavior mirrors the upstream Eliza demo:
// Say answers one sentence, SayMany streams words back,
// Chat replies conversationally to each sentence.
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"

	"connectrpc.com/connect"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	elizav1 "github.com/browser-grpc/grpc-over-datachannels/oracle/connect-eliza/gen"
	"github.com/browser-grpc/grpc-over-datachannels/oracle/connect-eliza/gen/elizav1connect"
)

type elizaServer struct{}

func (s *elizaServer) Say(
	_ context.Context,
	req *connect.Request[elizav1.SayRequest],
) (*connect.Response[elizav1.SayResponse], error) {
	if req.Msg.Sentence == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("sentence is required"))
	}
	resp := connect.NewResponse(&elizav1.SayResponse{
		Sentence: fmt.Sprintf("You said: %s", req.Msg.Sentence),
	})
	// Differential surface: echo the client's x-echo
	// request header into a response header, and always
	// stamp a response trailer, so transport tests can
	// assert headers/trailers/metadata forwarding
	// identically over HTTP and over the gateway.
	if v := req.Header().Get("x-echo"); v != "" {
		resp.Header().Set("x-echo-back", v)
	}
	resp.Trailer().Set("x-eliza-trailer", "done")
	return resp, nil
}

func (s *elizaServer) SayMany(
	_ context.Context,
	req *connect.Request[elizav1.SayRequest],
	stream *connect.ServerStream[elizav1.SayResponse],
) error {
	for _, word := range strings.Fields(req.Msg.Sentence) {
		if err := stream.Send(&elizav1.SayResponse{Sentence: word}); err != nil {
			return err
		}
	}
	return nil
}

func (s *elizaServer) Chat(
	_ context.Context,
	stream *connect.BidiStream[elizav1.SayRequest, elizav1.SayResponse],
) error {
	for {
		req, err := stream.Receive()
		if err != nil {
			// Client half-close ends the conversation.
			return nil
		}
		if err := stream.Send(&elizav1.SayResponse{
			Sentence: fmt.Sprintf("Eliza: you said %q", req.Sentence),
		}); err != nil {
			return err
		}
	}
}

func main() {
	addr := "127.0.0.1:18080"
	if len(os.Args) > 1 {
		addr = os.Args[1]
	}
	mux := http.NewServeMux()
	path, handler := elizav1connect.NewElizaServiceHandler(&elizaServer{})
	mux.Handle(path, handler)
	log.Printf("eliza oracle (connect-go) listening on %s%s", addr, path)
	// h2c (HTTP/2 prior knowledge, cleartext) is required:
	// Connect client/bidi streaming cannot run over
	// HTTP/1.1. The handler remains the stock connect-go
	// handler; only the server plumbing changes.
	log.Fatal(http.ListenAndServe(addr, h2c.NewHandler(mux, &http2.Server{})))
}
