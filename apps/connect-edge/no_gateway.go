//go:build !dc_connect || !cgo

package main

import (
	"errors"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
)

func enableConnect(*dc.HttpSignalingOptions, []byte) (func(), error) {
	return nil, errors.New("gateway requires the dc_connect build tag and libdc_connect")
}
