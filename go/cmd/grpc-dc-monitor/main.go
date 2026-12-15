// grpc-dc-monitor serves a local dashboard for one dedicated stdin event stream.
package main

import (
	"flag"
	"fmt"
	"github.com/browser-grpc/grpc-over-datachannels/go/monitoring"
	"os"
)

func main() {
	address := flag.String("listen", "127.0.0.1:9090", "loopback IP:port")
	flag.Parse()
	l, err := monitoring.Listen(monitoring.Options{Address: *address, Dashboard: true, Metrics: true})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "http://"+l.Address+"/")
	err = l.Consume(os.Stdin)
	l.Close()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
