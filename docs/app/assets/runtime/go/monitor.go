//go:build !js && !wasip1

package grpcdc

import "github.com/browser-grpc/grpc-over-datachannels/go/monitoring"

type MonitoringOptions = monitoring.Options

// EnableMonitoring starts an opt-in loopback listener. Call before serving.
// Close the returned listener when the application stops.
func (s *Server) EnableMonitoring(opts MonitoringOptions) (*monitoring.Listener, error) {
	l, err := monitoring.Listen(opts)
	if err == nil {
		s.SetMonitor(l.Monitor)
	}
	return l, err
}
