// Package main bridges generated protobuf endpoints and a Connect HTTP
// transport. It deliberately leaves message serialization to the stubs.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
	"github.com/browser-grpc/grpc-over-datachannels/go/monitoring"
)

const maxMessage = 16 << 20

// The generated .connect.json is also the gateway's method allowlist.
func routes(data []byte) ([]connect.Spec, error) {
	var binding struct {
		Version   int
		Transport string
		Methods   []struct{ Path, Kind string }
	}
	if err := json.Unmarshal(data, &binding); err != nil {
		return nil, err
	}
	if binding.Version != 1 || (binding.Transport != "connect" && binding.Transport != "all") || len(binding.Methods) == 0 {
		return nil, errors.New("expected a generated v1 Connect binding")
	}
	valid := regexp.MustCompile(`^/[A-Za-z_][A-Za-z_0-9]*(\.[A-Za-z_][A-Za-z_0-9]*)*/[A-Za-z_][A-Za-z_0-9]*$`)
	modes := map[string]connect.StreamType{"unary": connect.StreamTypeUnary, "client-streaming": connect.StreamTypeClient, "server-streaming": connect.StreamTypeServer, "bidi": connect.StreamTypeBidi}
	var specs []connect.Spec
	seen := map[string]bool{}
	for _, m := range binding.Methods {
		mode, ok := modes[m.Kind]
		if !ok || !valid.MatchString(m.Path) || seen[m.Path] {
			return nil, fmt.Errorf("invalid or duplicate method %q (%s)", m.Path, m.Kind)
		}
		seen[m.Path] = true
		specs = append(specs, connect.Spec{Procedure: m.Path, StreamType: mode})
	}
	return specs, nil
}

// Connect codecs can be called without transport context. Bind the path
// and direction to the call's own message instead of ambient state.
type message struct {
	data    []byte
	path    string
	request bool
}

func (m message) MarshalDC() []byte              { return m.data }
func (m *message) UnmarshalDC(data []byte) error { m.data = data; return nil }

type binaryCodec struct{}

func (binaryCodec) Name() string { return "proto" }
func (binaryCodec) MarshalWrite(_ context.Context, dst io.Writer, msg any) error {
	_, err := dst.Write(msg.(*message).data)
	return err
}
func (binaryCodec) UnmarshalRead(_ context.Context, src io.Reader, msg any) error {
	data, err := io.ReadAll(io.LimitReader(src, maxMessage+1))
	if len(data) > maxMessage {
		return connect.NewError(connect.CodeResourceExhausted, "message too large")
	}
	msg.(*message).data = data
	return err
}

func options(ws bool, headers, origins []string) []connecthttp.Option {
	opts := []connecthttp.Option{connecthttp.WithCodecs(binaryCodec{}), connecthttp.WithReadMaxBytes(maxMessage), connecthttp.WithSendMaxBytes(maxMessage)}
	if ws {
		opts = append(opts, connecthttp.WithWebSocket())
		if len(headers) > 0 {
			opts = append(opts, connecthttp.WithWebSocketAllowedHeaders(headers...))
		}
		if len(origins) > 0 {
			opts = append(opts, connecthttp.WithWebSocketAllowedOrigins(origins...))
		}
	}
	return opts
}

func applicationHeader(name string) bool {
	k := strings.ToLower(name)
	switch k {
	case "host", "connection", "content-length", "content-type", "content-encoding", "accept-encoding", "user-agent", "upgrade", "transfer-encoding", "trailer", "te", "origin", "cookie", "set-cookie", "proxy-authorization", "dc-codec", schemaHeader:
		return false
	}
	return !strings.HasPrefix(k, ":") && !strings.HasPrefix(k, "connect-") && !strings.HasPrefix(k, "grpc-") && !strings.HasPrefix(k, "sec-")
}

func toHTTP(dst *connect.Header, src map[string]string) {
	for k, v := range src {
		if applicationHeader(k) {
			dst.Set(k, v)
		}
	}
}
func toDC(src *connect.Header) map[string]string {
	md := map[string]string{}
	for k, vs := range src.All() {
		if applicationHeader(k) && len(vs) > 0 {
			md[strings.ToLower(k)] = strings.Join(vs, ", ")
		}
	}
	return md
}
func nativeError(err error) error {
	var e *connect.Error
	if errors.As(err, &e) {
		return dc.NewStatus(dc.Code(e.Code()), e.Message())
	}
	return dc.NewStatus(dc.Code(connect.CodeOf(err)), err.Error())
}
func httpError(err error) error {
	s := dc.Status(err)
	return connect.NewError(connect.Code(s.Code), s.Message)
}

// HTTP listener -> generated service. The channel may be a subprocess,
// a remote peer, or a transport owned by an embedding application.
func listener(specs []connect.Spec, channel *dc.Channel, opts ...connecthttp.Option) http.Handler {
	return listenerWithMonitor(specs, channel, nil, opts...)
}
func listenerWithMonitor(specs []connect.Spec, channel *dc.Channel, mon *monitoring.Listener, opts ...connecthttp.Option) http.Handler {
	return listenerWithCodec(specs, channel, mon, nil, opts...)
}
func listenerWithCodec(specs []connect.Spec, channel *dc.Channel, mon *monitoring.Listener, schema dc.DCS1Schema, opts ...connecthttp.Option) http.Handler {
	srv := connect.NewServer(func(next connect.ServerFunc) connect.ServerFunc {
		return func(ctx context.Context, s connect.Spec, stream connect.ServerStream) error {
			if mon == nil {
				return next(ctx, s, stream)
			}
			finish := mon.BeginRPC(s.Procedure)
			err := next(ctx, s, stream)
			status := "OK"
			if err != nil {
				status = dc.Code(connect.CodeOf(err)).Name()
			}
			finish(status, "", "")
			return err
		}
	})
	for _, spec := range specs {
		srv.Register(connect.Method{Spec: spec, Handler: func(ctx context.Context, s connect.Spec, stream connect.ServerStream) error {
			info, _ := connect.CallInfoForServerContext(ctx)
			if err := negotiateCodec(schema, s.Procedure, info); err != nil {
				return err
			}
			call, err := channel.OpenStream(ctx, s.Procedure, toDC(info.RequestHeader()))
			if err != nil {
				return httpError(err)
			}
			defer func() { toHTTP(info.ResponseTrailer(), call.Trailer()) }()
			send := func() error {
				for {
					m := message{path: s.Procedure, request: true}
					err := stream.Receive(&m)
					if errors.Is(err, io.EOF) {
						break
					}
					if err != nil {
						return err
					}
					if err := call.Send(m); err != nil {
						return httpError(err)
					}
					if s.StreamType == connect.StreamTypeUnary || s.StreamType == connect.StreamTypeServer {
						break
					}
				}
				return call.CloseSend()
			}
			failed := make(chan error, 1)
			if s.StreamType == connect.StreamTypeBidi {
				go func() {
					if err := send(); err != nil {
						failed <- err
						call.Cancel()
					}
				}()
			} else if err := send(); err != nil {
				call.Cancel()
				return err
			}
			first := true
			for {
				m := message{path: s.Procedure}
				err := call.Recv(&m)
				if first {
					toHTTP(info.ResponseHeader(), call.Header())
					first = false
				}
				if errors.Is(err, io.EOF) {
					return nil
				}
				if err != nil {
					select {
					case cause := <-failed:
						return cause
					default:
						return httpError(err)
					}
				}
				if err := stream.Send(&m); err != nil {
					call.Cancel()
					return err
				}
			}
		}})
	}
	mux := http.NewServeMux()
	connecthttp.Mount(mux, srv, opts...)
	return mux
}

// Generated client or WebRTC peer -> standard Connect backend.
func forward(specs []connect.Spec, transport connect.Transport) *dc.Server {
	return forwardWithCodec(specs, transport, nil)
}

func forwardWithCodec(specs []connect.Spec, transport connect.Transport, schema dc.DCS1Schema) *dc.Server {
	server := dc.NewServer()
	client := connect.NewClient(transport)
	var methods []dc.Method
	for _, spec := range specs {
		methods = append(methods, dc.Method{Path: spec.Procedure, Name: spec.Procedure[strings.LastIndex(spec.Procedure, "/")+1:], Kind: spec.StreamType.String(),
			Handler: func(ctx context.Context, req *dc.RequestStream, sink dc.ServerSink) error {
				ctx, info := connect.NewClientContext(ctx)
				toHTTP(info.RequestHeader(), dc.MetadataFromContext(ctx))
				if schema != nil {
					id, e := schema.SchemaID(spec.Procedure)
					if e != nil {
						return e
					}
					info.RequestHeader().Set(schemaHeader, id)
				}
				if trace := dc.TraceContextFromContext(ctx); trace != nil {
					info.RequestHeader().Set("traceparent", dc.FormatTraceparent(trace.TraceID, trace.SpanID, trace.Sampled))
				}
				defer func() { dc.SetTrailer(ctx, toDC(info.ResponseTrailer())) }()
				var stream connect.ClientStream
				var err error
				switch spec.StreamType {
				case connect.StreamTypeUnary, connect.StreamTypeServer:
					data, e := req.RecvRaw()
					if e != nil {
						return e
					}
					in := message{data: data, path: spec.Procedure, request: true}
					if spec.StreamType == connect.StreamTypeUnary {
						out := message{path: spec.Procedure}
						err = client.CallUnary(ctx, spec, &in, &out)
						dc.SetHeader(ctx, toDC(info.ResponseHeader()))
						if err != nil {
							return nativeError(err)
						}
						return sendReply(schema, info, sink, &out)
					}
					stream, err = client.CallServerStream(ctx, spec, &in)
				default:
					stream, err = client.CallClientStream(ctx, spec)
				}
				if err != nil {
					return nativeError(err)
				}
				defer stream.Close()
				if spec.StreamType == connect.StreamTypeClient || spec.StreamType == connect.StreamTypeBidi {
					send := func() error {
						for {
							data, e := req.RecvRaw()
							if errors.Is(e, io.EOF) {
								return stream.CloseSend()
							}
							if e != nil {
								return e
							}
							m := message{data: data, path: spec.Procedure, request: true}
							if e = stream.Send(&m); e != nil {
								return e
							}
						}
					}
					if spec.StreamType == connect.StreamTypeBidi {
						go func() {
							if e := send(); e != nil && !errors.Is(e, io.EOF) {
								stream.Close()
							}
						}()
					} else if e := send(); e != nil && !errors.Is(e, io.EOF) {
						return nativeError(e)
					}
				}
				first := true
				for {
					out := message{path: spec.Procedure}
					e := stream.Receive(&out)
					if first {
						dc.SetHeader(ctx, toDC(info.ResponseHeader()))
						first = false
					}
					if errors.Is(e, io.EOF) {
						if schema != nil {
							return nativeErrorIfMismatch(schema, spec.Procedure, info.ResponseHeader())
						}
						return nil
					}
					if e != nil {
						return nativeError(e)
					}
					if e := sendReply(schema, info, sink, &out); e != nil {
						return e
					}
					if spec.StreamType == connect.StreamTypeClient {
						return nil
					}
				}
			}})
	}
	server.RegisterService(dc.ServiceDesc{Name: "connect-edge", Methods: methods})
	return server
}
