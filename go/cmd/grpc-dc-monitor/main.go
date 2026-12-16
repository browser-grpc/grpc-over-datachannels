// grpc-dc-monitor consumes events from stdin or a supervised server's stdout.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"github.com/browser-grpc/grpc-over-datachannels/go/monitoring"
)

func supervise(ctx context.Context, l *monitoring.Listener, args []string) error {
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Env = append(os.Environ(), "GRPC_DC_MONITOR_URL=http://"+l.Address+"/")
	cmd.Stdin, cmd.Stderr = os.Stdin, os.Stderr
	events, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	if err := l.Consume(events); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return err
	}
	return cmd.Wait()
}

func run() error {
	address := flag.String("listen", "127.0.0.1:9090", "loopback IP:port")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "usage: grpc-dc-monitor [-listen IP:port] [-- server [args...]]")
		fmt.Fprintln(os.Stderr, "Read events from stdin or the server's stdout. Send logs to stderr.")
		flag.PrintDefaults()
	}
	flag.Parse()
	l, err := monitoring.Listen(monitoring.Options{Address: *address, Dashboard: true, Metrics: true})
	if err != nil {
		return err
	}
	defer l.Close()
	fmt.Fprintln(os.Stderr, "http://"+l.Address+"/")
	if flag.NArg() == 0 {
		return l.Consume(os.Stdin)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return supervise(ctx, l, flag.Args())
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
