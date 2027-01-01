// Independent grpc-go oracle for proto/echo.proto. No grpc-dc dependency.
// The default peer uses the stock protobuf codec. The opt-in codec below
// understands just the two Echo fixtures and independently checks DCS1 bytes.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/encoding"
	"google.golang.org/grpc/encoding/gzip"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/dynamicpb"
)

const schemaHeader = "dc-struct-schema"
const service = "echo.Echo"

var request, reply protoreflect.MessageDescriptor
var methods = []string{"Unary", "ClientStream", "ServerStream", "Bidi"}

func path(n int) string { return "/" + service + "/" + methods[n] }

func layout(n int) string {
	type rules struct {
		Label    int     `json:"label"`
		Default  *string `json:"default_value"`
		Oneof    *int    `json:"oneof"`
		Optional bool    `json:"optional"`
	}
	graph := map[string]any{}
	for _, d := range []protoreflect.MessageDescriptor{request, reply} {
		var fields []any
		for i := 0; i < d.Fields().Len(); i++ {
			f := d.Fields().Get(i)
			fields = append(fields, []any{f.Number(), f.Name(), int(f.Kind()), "", rules{Label: 1}})
		}
		graph[string(d.FullName())] = []any{"proto3", false, fields}
	}
	b, err := json.Marshal([]any{"DCS1/layout/1", path(n), n, request.FullName(), reply.FullName(), graph})
	check(err)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func fingerprint(m *dynamicpb.Message) uint32 {
	h := fnv.New32a()
	h.Write([]byte(m.Descriptor().FullName()))
	return h.Sum32()
}

type echoCodec struct{}

func (echoCodec) Name() string { return "dcs1" }

var le = binary.LittleEndian

func (echoCodec) Marshal(msg any) ([]byte, error) {
	m := msg.(*dynamicpb.Message)
	fields := m.Descriptor().Fields()
	text := m.Get(fields.Get(0)).String()
	fixed := 16 + 8*fields.Len()
	buf := make([]byte, fixed+len(text))
	copy(buf, "DCS1")
	le.PutUint32(buf[4:], uint32(len(buf)))
	le.PutUint32(buf[8:], fingerprint(m))
	if text != "" {
		buf[12] = 1
		le.PutUint32(buf[16:], uint32(fixed))
		le.PutUint32(buf[20:], uint32(len(text)))
		copy(buf[fixed:], text)
	}
	for i := 1; i < fields.Len(); i++ {
		if v := m.Get(fields.Get(i)).Int(); v != 0 {
			buf[12] |= 1 << i
			le.PutUint64(buf[16+8*i:], uint64(v))
		}
	}
	return buf, nil
}
func (echoCodec) Unmarshal(buf []byte, msg any) error {
	m := msg.(*dynamicpb.Message)
	fields := m.Descriptor().Fields()
	fixed := 16 + 8*fields.Len()
	if len(buf) < fixed || string(buf[:4]) != "DCS1" || int(le.Uint32(buf[4:])) != len(buf) || le.Uint32(buf[8:]) != fingerprint(m) {
		return errors.New("invalid DCS1 Echo header")
	}
	m.Reset()
	if buf[12]&1 != 0 {
		if int(le.Uint32(buf[16:])) != fixed || int(le.Uint32(buf[20:])) != len(buf)-fixed || !utf8.Valid(buf[fixed:]) {
			return errors.New("invalid DCS1 Echo string")
		}
		m.Set(fields.Get(0), protoreflect.ValueOfString(string(buf[fixed:])))
	}
	for i := 1; i < fields.Len(); i++ {
		if buf[12]&(1<<i) != 0 {
			m.Set(fields.Get(i), protoreflect.ValueOfInt32(int32(le.Uint64(buf[16+8*i:]))))
		}
	}
	return nil
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
func equal(actual, want any) {
	if actual != want {
		log.Fatalf("got %v, want %v", actual, want)
	}
}
func message(d protoreflect.MessageDescriptor, text string, i int) *dynamicpb.Message {
	m := dynamicpb.NewMessage(d)
	m.Set(d.Fields().Get(0), protoreflect.ValueOfString(text))
	m.Set(d.Fields().Get(1), protoreflect.ValueOfInt32(int32(i)))
	return m
}
func text(m *dynamicpb.Message) string { return m.Get(m.Descriptor().Fields().Get(0)).String() }
func count(m *dynamicpb.Message) int   { return int(m.Get(m.Descriptor().Fields().Get(1)).Int()) }

func peer(ctx context.Context, n int, custom bool) (metadata.MD, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	ids := md.Get(schemaHeader)
	if custom {
		if len(ids) != 1 || ids[0] != layout(n) {
			return nil, status.Error(codes.FailedPrecondition, "DCS1 schema mismatch")
		}
		check(grpc.SetHeader(ctx, metadata.Pairs(schemaHeader, layout(n))))
	} else if len(ids) != 0 || len(md.Get("dc-codec")) != 0 {
		return nil, status.Error(codes.InvalidArgument, "codec header leaked")
	}
	grpc.SetTrailer(ctx, metadata.Pairs("x-oracle-end", "yes"))
	return md, nil
}
func serve(addr string, custom bool) {
	desc := grpc.ServiceDesc{ServiceName: service, HandlerType: (*interface{})(nil)}
	desc.Methods = []grpc.MethodDesc{{MethodName: methods[0], Handler: func(_ any, ctx context.Context, decode func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
		md, err := peer(ctx, 0, custom)
		if err != nil {
			return nil, err
		}
		m := dynamicpb.NewMessage(request)
		if err := decode(m); err != nil {
			return nil, err
		}
		if text(m) == "fail" {
			return nil, status.Error(codes.InvalidArgument, "asked to fail")
		}
		if ms := m.Get(request.Fields().Get(2)).Int(); ms > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(ms) * time.Millisecond):
			}
		}
		s := "echo: " + text(m)
		if v := md.Get("x-echo"); len(v) > 0 {
			s += " [" + v[0] + "]"
		}
		return message(reply, s, 0), nil
	}}}
	for n := 1; n < 4; n++ {
		desc.Streams = append(desc.Streams, grpc.StreamDesc{StreamName: methods[n], ClientStreams: n&1 != 0, ServerStreams: n&2 != 0, Handler: func(_ any, s grpc.ServerStream) error {
			if _, err := peer(s.Context(), n, custom); err != nil {
				return err
			}
			var parts []string
			for {
				m := dynamicpb.NewMessage(request)
				err := s.RecvMsg(m)
				if err == io.EOF {
					break
				}
				if err != nil {
					return err
				}
				parts = append(parts, text(m))
				if n == 2 {
					for i := 0; i < count(m); i++ {
						if err = s.SendMsg(message(reply, text(m), i)); err != nil {
							return err
						}
					}
				} else if n == 3 {
					if err = s.SendMsg(message(reply, text(m), len(parts)-1)); err != nil {
						return err
					}
				}
			}
			if n == 1 {
				return s.SendMsg(message(reply, strings.Join(parts, "+"), len(parts)))
			}
			return nil
		}})
	}
	l, err := net.Listen("tcp", addr)
	check(err)
	server := grpc.NewServer()
	server.RegisterService(&desc, struct{}{})
	fmt.Println("ready", l.Addr())
	check(server.Serve(l))
}

func call(conn *grpc.ClientConn, n int, custom bool, bad bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "x-echo", "meta", "authorization", "Bearer test-only",
		"traceparent", "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01")
	if custom {
		id := layout(n)
		if bad {
			id = "wrong"
		}
		ctx = metadata.AppendToOutgoingContext(ctx, schemaHeader, id)
	}
	var headers metadata.MD
	if n == 0 {
		output := dynamicpb.NewMessage(reply)
		err := conn.Invoke(ctx, path(0), message(request, "hello", 0), output, grpc.Header(&headers))
		if bad {
			equal(status.Code(err), codes.FailedPrecondition)
			return
		}
		check(err)
		equal(text(output), "echo: hello [meta]")
		err = conn.Invoke(ctx, path(0), message(request, "fail", 0), output)
		equal(status.Code(err), codes.InvalidArgument)
	} else {
		s, err := conn.NewStream(ctx, &grpc.StreamDesc{ClientStreams: n&1 != 0, ServerStreams: n&2 != 0}, path(n))
		check(err)
		inputs := []string{"a", "b", "c"}
		if n == 2 {
			inputs = []string{"tick"}
		}
		for _, in := range inputs {
			check(s.SendMsg(message(request, in, 3)))
		}
		check(s.CloseSend())
		headers, err = s.Header()
		check(err)
		expected := []string{"a", "b", "c"}
		if n == 2 {
			expected = []string{"tick", "tick", "tick"}
		}
		if n == 1 {
			expected = []string{"a+b+c"}
		}
		for i, want := range expected {
			output := dynamicpb.NewMessage(reply)
			check(s.RecvMsg(output))
			equal(text(output), want)
			if n == 1 {
				equal(count(output), 3)
			} else {
				equal(count(output), i)
			}
		}
		equal(s.RecvMsg(dynamicpb.NewMessage(reply)), io.EOF)
	}
	if custom {
		equal(strings.Join(headers.Get(schemaHeader), ","), layout(n))
	} else {
		equal(len(headers.Get(schemaHeader)), 0)
	}
}

func main() {
	server := flag.String("listen", "", "listen on addr")
	target := flag.String("target", "", "test against addr")
	root := flag.String("ca", "", "private TLS root")
	custom := flag.Bool("dcs1", false, "use independent Echo fixture codec")
	flag.Parse()
	fd, err := os.ReadFile("fixtures/echo_descriptor_set.bin")
	check(err)
	var set descriptorpb.FileDescriptorSet
	check(proto.Unmarshal(fd, &set))
	files, err := protodesc.NewFiles(&set)
	check(err)
	file, err := files.FindFileByPath("echo.proto")
	check(err)
	request = file.Messages().ByName("EchoRequest")
	reply = file.Messages().ByName("EchoResponse")
	if *custom {
		encoding.RegisterCodec(echoCodec{})
	}
	if *server != "" {
		serve(*server, *custom)
		return
	}
	var creds credentials.TransportCredentials = insecure.NewCredentials()
	if *root != "" {
		creds, err = credentials.NewClientTLSFromFile(*root, "localhost")
		check(err)
	}
	opts := []grpc.CallOption{grpc.UseCompressor(gzip.Name)}
	if *custom {
		opts = append(opts, grpc.CallContentSubtype("dcs1"))
	}
	conn, err := grpc.NewClient(*target, grpc.WithTransportCredentials(creds), grpc.WithDefaultCallOptions(opts...))
	check(err)
	defer conn.Close()
	if *custom {
		call(conn, 0, true, true)
	}
	for n := 0; n < 4; n++ {
		call(conn, n, *custom, false)
	}
	fmt.Println("grpc-go four modes, status, metadata and gzip passed")
}
