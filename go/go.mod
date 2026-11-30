module github.com/browser-grpc/grpc-over-datachannels/go

go 1.26.0

require (
	connectrpc.com/connect v1.21.1
	github.com/browser-grpc/grpc-over-datachannels/webrtc/go v0.0.0
	google.golang.org/protobuf v1.36.12
)

replace github.com/browser-grpc/grpc-over-datachannels/webrtc/go => ../webrtc/go
