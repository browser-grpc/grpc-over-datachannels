module github.com/browser-grpc/grpc-over-datachannels/apps/connect-edge

go 1.26.0

require (
	connectrpc.com/connect/v2 v2.2.0
	github.com/browser-grpc/grpc-over-datachannels/go v0.0.0
	github.com/browser-grpc/grpc-over-datachannels/webrtc/go v0.0.0
)

require (
	github.com/coder/websocket v1.8.15 // indirect
	google.golang.org/protobuf v1.36.12 // indirect
)

replace github.com/browser-grpc/grpc-over-datachannels/go => ../../go

replace github.com/browser-grpc/grpc-over-datachannels/webrtc/go => ../../webrtc/go
