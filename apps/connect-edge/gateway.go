//go:build dc_connect && cgo

package main

/*
#cgo CFLAGS: -I${SRCDIR}/../../crates/dc-connect-ffi/include
#cgo LDFLAGS: -ldc_connect
#include "dc_connect.h"
*/
import "C"

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
	"sync"
	"unsafe"
)

// The Rust route table is immutable. Shutdown must wait for in-flight
// conversions, but never for a blocked SCTP read.
type adapter struct {
	sync.RWMutex
	handle *C.dc_connect_adapter_t
	known  map[string]bool
}
type muxTransport struct {
	*dc.DcTransport
	*adapter
}

func enableConnect(config *dc.HttpSignalingOptions, raw []byte) (func(), error) {
	specs, err := routes(raw)
	if err != nil {
		return nil, err
	}
	known := make(map[string]bool, len(specs))
	for _, s := range specs {
		known[s.Procedure] = true
	}
	a := &adapter{known: known, handle: C.dc_connect_adapter_new((*C.uint8_t)(unsafe.Pointer(&raw[0])), C.size_t(len(raw)), 0)}
	if a.handle == nil {
		return nil, errors.New("invalid Connect mux binding")
	}
	config.ConnectTransport = func(t *dc.DcTransport) dc.Transport { return &muxTransport{t, a} }
	return func() { a.Lock(); defer a.Unlock(); C.dc_connect_adapter_free(a.handle); a.handle = nil }, nil
}
func (a *adapter) convert(frame []byte, encode C.uint8_t) ([]byte, error) {
	a.RLock()
	defer a.RUnlock()
	if a.handle == nil || len(frame) == 0 || len(frame) > maxMessage+9 {
		return nil, errors.New("invalid frame or closed gateway")
	}
	buf := make([]byte, len(frame)+512)
	for {
		n := C.dc_connect_adapter_frame(a.handle, encode, (*C.uint8_t)(unsafe.Pointer(&frame[0])), C.size_t(len(frame)), (*C.uint8_t)(unsafe.Pointer(&buf[0])), C.size_t(len(buf)))
		if n >= 0 {
			return buf[:n], nil
		}
		if n != -2 || len(buf) >= maxMessage+9 {
			return nil, errors.New("invalid Connect frame")
		}
		buf = make([]byte, min(len(buf)*2, maxMessage+9))
	}
}
func (t *muxTransport) Recv() ([]byte, error) {
	for {
		data, e := t.DcTransport.Recv()
		if e != nil {
			return nil, e
		}
		frame, e := t.convert(data, 0)
		if e == nil {
			return frame, nil
		}
		// An unknown procedure ends only its RPC. Never forward arbitrary
		// URLs or reinterpret a malformed message as a registered method.
		if len(data) >= 9 && data[4] == 6 && int(binary.BigEndian.Uint32(data[5:])) == len(data)-9 {
			var hdr struct {
				Path string `json:":path"`
			}
			if json.Unmarshal(data[9:], &hdr) == nil && hdr.Path != "" && !t.known[hdr.Path] {
				response, _ := dc.EncodeFrame(dc.FrameTrailers, binary.BigEndian.Uint32(data), []byte(`{"code":12,"message":"unknown method"}`))
				if err := t.Send(response); err != nil {
					return nil, err
				}
				continue
			}
		}
		t.DcTransport.Close()
		return nil, e
	}
}
func (t *muxTransport) Send(data []byte) error {
	frame, e := t.convert(data, 1)
	if e != nil {
		return e
	}
	return t.DcTransport.Send(frame)
}
