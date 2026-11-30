//go:build dc_connect

package connectmux

// Reversed differential (Go): the OFFICIAL connect-go
// client, through a mux RoundTripper, talks to a
// GENERATED grpc-dc Echo server served by
// ServeConnectMuxServer — the same handler table also
// registered on a grpcdc.Server (dual registration is
// exercised by construction: RegisterEchoServer feeds
// both). Observables mirror the forward harness.

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/dynamicpb"
	"os"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
	examples "github.com/browser-grpc/grpc-over-datachannels/go/examples"
)

// --- generated Echo handler impl (same observables as JS) ---

type echoImpl struct{}

func (echoImpl) Unary(_ context.Context, req *examples.EchoRequest) (*examples.EchoResponse, error) {
	if req.Message == "fail" {
		return nil, grpcdc.NewStatus(grpcdc.CodeInvalidArgument, "asked to fail")
	}
	return &examples.EchoResponse{Message: "echo: " + req.Message}, nil
}

func (echoImpl) ServerStream(req *examples.EchoRequest, stream examples.EchoServerStreamServer) error {
	for i := int32(0); i < req.Count; i++ {
		if err := stream.Send(&examples.EchoResponse{Message: req.Message, Index: i}); err != nil {
			return err
		}
	}
	return nil
}

func (echoImpl) ClientStream(stream examples.EchoClientStreamServer) error {
	var parts []string
	for {
		req, err := stream.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		parts = append(parts, req.Message)
	}
	return stream.SendAndClose(&examples.EchoResponse{
		Message: strings.Join(parts, "+"),
		Index:   int32(len(parts)),
	})
}

func (echoImpl) Bidi(stream examples.EchoBidiServer) error {
	var idx int32
	for {
		req, err := stream.Recv()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if err := stream.Send(&examples.EchoResponse{
			Message: fmt.Sprintf("eliza: you said %s", req.Message),
			Index:   idx,
		}); err != nil {
			return err
		}
		idx++
	}
}

// --- dynamic message wrappers for the official client ---
// (grpc-dc's generated Echo types use MarshalDC, not
// protobuf-go; the official connect-go client is generic
// over message types, so test-local wrappers carry
// dynamicpb messages through its official Codec API.)

type echoReqMsg struct{ M *dynamicpb.Message }
type echoRespMsg struct{ M *dynamicpb.Message }

type dynCodec struct {
	reqDesc  protoreflect.MessageDescriptor
	respDesc protoreflect.MessageDescriptor
}

func (dynCodec) Name() string { return "proto" }

func (c dynCodec) Marshal(v any) ([]byte, error) {
	switch m := v.(type) {
	case *echoReqMsg:
		return proto.Marshal(m.M)
	case *echoRespMsg:
		return proto.Marshal(m.M)
	default:
		return nil, fmt.Errorf("dynCodec marshal: %T", v)
	}
}

func (c dynCodec) Unmarshal(data []byte, v any) error {
	switch m := v.(type) {
	case *echoReqMsg:
		m.M = dynamicpb.NewMessage(c.reqDesc)
		return proto.Unmarshal(data, m.M)
	case *echoRespMsg:
		m.M = dynamicpb.NewMessage(c.respDesc)
		return proto.Unmarshal(data, m.M)
	default:
		return fmt.Errorf("dynCodec unmarshal: %T", v)
	}
}

func echoFileDesc(t *testing.T) protoreflect.FileDescriptor {
	t.Helper()
	raw, err := os.ReadFile("../../fixtures/echo_descriptor_set.bin")
	if err != nil {
		t.Fatal(err)
	}
	var set descriptorpb.FileDescriptorSet
	if err := proto.Unmarshal(raw, &set); err != nil {
		t.Fatal(err)
	}
	fd, err := protodesc.NewFile(set.File[0], nil)
	if err != nil {
		t.Fatal(err)
	}
	return fd
}

// --- TCP frame conn (u32 length-prefixed mux frames) ---

type tcpFrameConn struct {
	conn net.Conn
	mu   sync.Mutex
	buf  []byte
}

func (c *tcpFrameConn) SendFrame(frame []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(frame)))
	if _, err := c.conn.Write(hdr[:]); err != nil {
		return err
	}
	_, err := c.conn.Write(frame)
	return err
}

func (c *tcpFrameConn) RecvFrame() ([]byte, error) {
	for len(c.buf) < 4 {
		if err := c.fill(); err != nil {
			return nil, err
		}
	}
	n := binary.BigEndian.Uint32(c.buf[:4])
	for len(c.buf) < 4+int(n) {
		if err := c.fill(); err != nil {
			return nil, err
		}
	}
	frame := append([]byte(nil), c.buf[4:4+n]...)
	c.buf = c.buf[4+n:]
	return frame, nil
}

func (c *tcpFrameConn) fill() error {
	chunk := make([]byte, 8192)
	n, err := c.conn.Read(chunk)
	if n > 0 {
		c.buf = append(c.buf, chunk[:n]...)
	}
	return err
}

// --- mux RoundTripper for the official connect-go client ---

// Translates a Connect HTTP request (enveloped body)
// into mux frames on a fresh client mux + TCP conn, and
// the mux response back into an HTTP response.
type muxRoundTripper struct {
	addr string
	mux  *Mux
}

func (rt *muxRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	tcp, err := net.Dial("tcp", rt.addr)
	if err != nil {
		return nil, err
	}
	conn := &tcpFrameConn{conn: tcp}
	mux := NewMux(true)
	streaming := strings.Contains(req.Header.Get("Content-Type"), "connect+")
	kind := "unary"
	if streaming {
		kind = "streaming"
	}
	stream, frame, err := mux.OpenStream(req.URL.Path, kind, nil)
	if err != nil {
		tcp.Close()
		return nil, err
	}
	if err := conn.SendFrame(frame); err != nil {
		tcp.Close()
		return nil, err
	}
	sendData := func(payload []byte) error {
		df, err := mux.Data(stream, payload)
		if err != nil {
			return err
		}
		return conn.SendFrame(df)
	}
	halfClose := func() {
		if hc, err := mux.HalfClose(stream); err == nil {
			_ = conn.SendFrame(hc)
		}
	}
	if !streaming {
		// Connect unary: raw (non-enveloped) proto body in,
		// raw proto body or JSON error out. Buffer the mux
		// response so the HTTP status can carry the error.
		defer tcp.Close()
		defer mux.Close()
		body, _ := io.ReadAll(req.Body)
		if len(body) > 0 {
			if err := sendData(body); err != nil {
				return nil, err
			}
		}
		halfClose()
		var payload, endPayload []byte
		for {
			raw, err := conn.RecvFrame()
			if err != nil {
				return nil, err
			}
			ev, err := mux.OnMessage(raw)
			if err != nil {
				return nil, err
			}
			switch ev.Kind {
			case EventData:
				payload = append(payload, ev.Payload...)
			case EventEnd:
				endPayload = ev.Payload
			case EventReset:
				return nil, fmt.Errorf("stream reset")
			}
			if ev.Kind == EventEnd {
				break
			}
		}
		var endDoc struct {
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(endPayload, &endDoc)
		if endDoc.Error != nil {
			status := 500
			if c := CodeFromString(endDoc.Error.Code); c >= 0 {
				status = int(CodeHTTPStatus(uint8(c)))
			}
			errBody, _ := json.Marshal(map[string]string{
				"code": endDoc.Error.Code, "message": endDoc.Error.Message})
			return &http.Response{
				StatusCode:    status,
				Header:        http.Header{"Content-Type": []string{"application/json"}},
				Body:          io.NopCloser(bytes.NewReader(errBody)),
				ContentLength: int64(len(errBody)),
				Request:       req,
			}, nil
		}
		return &http.Response{
			StatusCode:    200,
			Header:        http.Header{"Content-Type": []string{"application/proto"}},
			Body:          io.NopCloser(bytes.NewReader(payload)),
			ContentLength: int64(len(payload)),
			Request:       req,
		}, nil
	}
	// Connect streaming: enveloped bodies both ways. Pump
	// the request body concurrently (bidi interleaves).
	go func() {
		defer halfClose()
		hdr := make([]byte, 5)
		for {
			if _, err := io.ReadFull(req.Body, hdr); err != nil {
				return
			}
			ln := int(binary.BigEndian.Uint32(hdr[1:5]))
			payload := make([]byte, ln)
			if _, err := io.ReadFull(req.Body, payload); err != nil {
				return
			}
			if hdr[0]&0x02 != 0 {
				return // end-of-stream envelope
			}
			if err := sendData(payload); err != nil {
				return
			}
		}
	}()
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		defer tcp.Close()
		for {
			raw, err := conn.RecvFrame()
			if err != nil {
				return
			}
			ev, err := mux.OnMessage(raw)
			if err != nil {
				return
			}
			switch ev.Kind {
			case EventData:
				env := make([]byte, 5+len(ev.Payload))
				binary.BigEndian.PutUint32(env[1:5], uint32(len(ev.Payload)))
				copy(env[5:], ev.Payload)
				_, _ = pw.Write(env)
			case EventEnd:
				env := make([]byte, 5+len(ev.Payload))
				env[0] = 0x02
				binary.BigEndian.PutUint32(env[1:5], uint32(len(ev.Payload)))
				copy(env[5:], ev.Payload)
				_, _ = pw.Write(env)
				return
			case EventReset:
				return
			}
		}
	}()
	return &http.Response{
		StatusCode: 200,
		Proto:      "HTTP/2.0",
		ProtoMajor: 2,
		Header:     http.Header{"Content-Type": []string{"application/connect+proto"}},
		Body:       pr,
		Request:    req,
	}, nil
}

func TestConnectGoClientVsGeneratedServer(t *testing.T) {
	// Server: generated Echo handlers, dual-registered.
	grpcServer := grpcdc.NewServer()
	examples.RegisterEchoServer(grpcServer, echoImpl{})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				_ = ServeConnectMuxServer(grpcServer, &tcpFrameConn{conn: conn})
			}(c)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	fd := echoFileDesc(t)
	reqDesc := fd.Messages().ByName("EchoRequest")
	respDesc := fd.Messages().ByName("EchoResponse")
	codec := dynCodec{reqDesc: reqDesc, respDesc: respDesc}
	newReq := func(msg string, count int32) *echoReqMsg {
		m := dynamicpb.NewMessage(reqDesc)
		m.Set(reqDesc.Fields().ByName("message"), protoreflect.ValueOfString(msg))
		m.Set(reqDesc.Fields().ByName("count"), protoreflect.ValueOfInt32(count))
		return &echoReqMsg{M: m}
	}
	respText := func(m *echoRespMsg) string {
		return m.M.Get(respDesc.Fields().ByName("message")).String()
	}
	rt := &muxRoundTripper{addr: ln.Addr().String()}

	unary := connect.NewClient[echoReqMsg, echoRespMsg](
		&http.Client{Transport: rt}, "http://mux/echo.Echo/Unary",
		connect.WithCodec(codec))
	resp, err := unary.CallUnary(ctx, connect.NewRequest(newReq("hello", 0)))
	if err != nil {
		t.Fatalf("unary: %v", err)
	}
	if got := respText(resp.Msg); got != "echo: hello" {
		t.Fatalf("unary = %q", got)
	}

	_, err = unary.CallUnary(ctx, connect.NewRequest(newReq("fail", 0)))
	if err == nil {
		t.Fatal("expected error")
	}
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("code = %v, want InvalidArgument (%v)", connect.CodeOf(err), err)
	}
	if !strings.Contains(err.Error(), "asked to fail") {
		t.Fatalf("error message = %v, want handler message", err)
	}

	// Server-streaming.
	ssClient := connect.NewClient[echoReqMsg, echoRespMsg](
		&http.Client{Transport: rt}, "http://mux/echo.Echo/ServerStream",
		connect.WithCodec(codec))
	ss, err := ssClient.CallServerStream(ctx, connect.NewRequest(newReq("hi", 3)))
	if err != nil {
		t.Fatalf("server-stream call: %v", err)
	}
	var gotSS []string
	for ss.Receive() {
		gotSS = append(gotSS, respText(ss.Msg()))
	}
	if err := ss.Err(); err != nil {
		t.Fatalf("server-stream: %v", err)
	}
	if len(gotSS) != 3 {
		t.Fatalf("server-stream got %v, want 3 messages", gotSS)
	}

	// Client-streaming.
	csClient := connect.NewClient[echoReqMsg, echoRespMsg](
		&http.Client{Transport: rt}, "http://mux/echo.Echo/ClientStream",
		connect.WithCodec(codec))
	cs := csClient.CallClientStream(ctx)
	for _, part := range []string{"a", "b", "c"} {
		if err := cs.Send(newReq(part, 0)); err != nil {
			t.Fatalf("client-stream send: %v", err)
		}
	}
	csResp, err := cs.CloseAndReceive()
	if err != nil {
		t.Fatalf("client-stream close: %v", err)
	}
	if got := respText(csResp.Msg); got != "a+b+c" {
		t.Fatalf("client-stream = %q, want a+b+c", got)
	}

	// Bidi-streaming: interleaved send/receive.
	bidiClient := connect.NewClient[echoReqMsg, echoRespMsg](
		&http.Client{Transport: rt}, "http://mux/echo.Echo/Bidi",
		connect.WithCodec(codec))
	bidi := bidiClient.CallBidiStream(ctx)
	for _, word := range []string{"one", "two"} {
		if err := bidi.Send(newReq(word, 0)); err != nil {
			t.Fatalf("bidi send: %v", err)
		}
		msg, err := bidi.Receive()
		if err != nil {
			t.Fatalf("bidi receive: %v", err)
		}
		if got, want := respText(msg), "eliza: you said "+word; got != want {
			t.Fatalf("bidi = %q, want %q", got, want)
		}
	}
	if err := bidi.CloseRequest(); err != nil {
		t.Fatalf("bidi close request: %v", err)
	}
	if _, err := bidi.Receive(); !errors.Is(err, io.EOF) {
		t.Fatalf("bidi end: got %v, want EOF", err)
	}
	_ = bidi.CloseResponse()
}
