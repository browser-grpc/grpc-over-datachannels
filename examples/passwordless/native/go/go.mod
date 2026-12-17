module example.com/vault

go 1.26.12

replace github.com/browser-grpc/grpc-over-datachannels/go => ../../../../go

replace github.com/browser-grpc/grpc-over-datachannels/webrtc/go => ../../../../webrtc/go

require (
	github.com/browser-grpc/grpc-over-datachannels/go v0.0.0
	github.com/golang-jwt/jwt/v5 v5.4.0
)

require github.com/browser-grpc/grpc-over-datachannels/webrtc/go v0.0.0 // indirect
