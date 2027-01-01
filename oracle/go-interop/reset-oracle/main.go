// Local HTTP/2 differential. Run the pinned, unmodified grpc-go client
// first and report its statuses. Each subsequent connection sees the
// same sequence of RST_STREAM frames. There is no grpc-dc code here.
package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	pb "google.golang.org/grpc/interop/grpc_testing"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// Include extension IDs that alias CANCEL if truncated or masked.
var resets = []http2.ErrCode{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 0x108, 0x80000008, 0xffffffff}

func serve(conn net.Conn, completed *atomic.Int32) error {
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(45 * time.Second)); err != nil {
		return err
	}
	preface := make([]byte, len(http2.ClientPreface))
	if _, err := io.ReadFull(conn, preface); err != nil {
		return err
	}
	if string(preface) != http2.ClientPreface {
		return fmt.Errorf("missing client preface")
	}
	frames := http2.NewFramer(conn, conn)
	if err := frames.WriteSettings(); err != nil {
		return err
	}
	// grpc-go transparently replays REFUSED_STREAM. Its request index
	// stays stable across the replay. Generated clients issue sequential calls.
	frames.ReadMetaHeaders = hpack.NewDecoder(4096, nil)
	var block bytes.Buffer
	enc := hpack.NewEncoder(&block)
	index := 0
	for index < len(resets) {
		f, err := frames.ReadFrame()
		if err != nil {
			return fmt.Errorf("before reset index %d: %w", index, err)
		}
		switch frame := f.(type) {
		case *http2.MetaHeadersFrame:
			for _, field := range frame.Fields {
				if field.Name == "x-reset-index" {
					n, err := strconv.Atoi(field.Value)
					if err != nil || n < 0 || n >= len(resets) {
						return fmt.Errorf("invalid reset index")
					}
					index = n
				}
			}
		case *http2.SettingsFrame:
			if !frame.IsAck() {
				if err := frames.WriteSettingsAck(); err != nil {
					return err
				}
			}
		case *http2.PingFrame:
			if !frame.IsAck() {
				if err := frames.WritePing(true, frame.Data); err != nil {
					return err
				}
			}
		case *http2.DataFrame:
			if !frame.StreamEnded() {
				continue
			}
			block.Reset()
			if err := enc.WriteField(hpack.HeaderField{Name: ":status", Value: "200"}); err != nil {
				return err
			}
			if err := enc.WriteField(hpack.HeaderField{Name: "content-type", Value: "application/grpc"}); err != nil {
				return err
			}
			if err := frames.WriteHeaders(http2.HeadersFrameParam{StreamID: frame.StreamID, EndHeaders: true, BlockFragment: block.Bytes()}); err != nil {
				return err
			}
			if err := frames.WriteRSTStream(frame.StreamID, resets[index]); err != nil {
				return err
			}
			index++
		}
	}
	completed.Add(1)
	// Avoid racing the last reset with TCP close or a late WINDOW_UPDATE.
	if err := conn.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, conn)
	return nil
}

func reference(addr string) ([]string, error) {
	cc, err := grpc.NewClient("passthrough:///"+addr, grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithDisableRetry())
	if err != nil {
		return nil, err
	}
	defer cc.Close()
	client := pb.NewTestServiceClient(cc)
	var expected []string
	for i, reset := range resets {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		ctx = metadata.AppendToOutgoingContext(ctx, "x-reset-index", strconv.Itoa(i))
		_, err = client.EmptyCall(ctx, &pb.Empty{})
		cancel()
		if err == nil || status.Code(err) == codes.DeadlineExceeded {
			return nil, fmt.Errorf("reset %d: %v", reset, err)
		}
		expected = append(expected, strconv.Itoa(int(status.Code(err))))
	}
	return expected, nil
}

func main() {
	want := flag.Int("clients", 1, "expected generated client connections in the test command")
	flag.Parse()
	var completed, failed atomic.Int32
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				if err := serve(c, &completed); err != nil {
					failed.Add(1)
					log.Print(err)
				}
			}()
		}
	}()
	codes, err := reference(ln.Addr().String())
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("grpc-go RST_STREAM statuses:", strings.Join(codes, ","))
	if flag.NArg() == 0 {
		return
	}
	cmd := exec.Command(flag.Arg(0), flag.Args()[1:]...)
	cmd.Env = append(os.Environ(), "GRPC_DC_HTTP2_RESETS="+ln.Addr().String()+","+strings.Join(codes, ","))
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		log.Fatal(err)
	}
	// One connection also belongs to the reference client.
	if n := int(completed.Load()) - 1; n != *want || failed.Load() != 0 {
		log.Fatalf("reset checks: got %d completed clients, want %d, %d incomplete connections", n, *want, failed.Load())
	}
	fmt.Printf("HTTP/2 reset differential: %d clients x %d codes passed\n", *want, len(resets))
}
