package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/browser-grpc/grpc-over-datachannels/go/monitoring"
)

func TestProducer(t *testing.T) {
	if os.Getenv("MONITOR_TEST_CHILD") != "yes" {
		return
	}
	if os.Getenv("GRPC_DC_MONITOR_URL") != os.Getenv("EXPECTED_URL") {
		os.Exit(9)
	}
	switch os.Args[len(os.Args)-1] {
	case "bad":
		fmt.Println("private log")
		time.Sleep(time.Minute)
	case "exit":
		os.Exit(7)
	case "two words":
		fmt.Println("begin 1 /echo.Echo/Unary\nend 1 OK")
	default:
		os.Exit(8)
	}
	os.Exit(0)
}

func TestSupervise(t *testing.T) {
	l, err := monitoring.Listen(monitoring.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	t.Setenv("MONITOR_TEST_CHILD", "yes")
	t.Setenv("EXPECTED_URL", "http://"+l.Address+"/")
	for _, tc := range []struct{ arg, want string }{{"two words", ""}, {"bad", "line 1"}, {"exit", "exit status 7"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		err := supervise(ctx, l, []string{os.Args[0], "-test.run=^TestProducer$", "--", tc.arg})
		cancel()
		if (tc.want == "") != (err == nil) || err != nil && !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: %v", tc.arg, err)
		}
	}
	if l.Snapshot().Calls != 1 {
		t.Fatal("missing handler completion")
	}
}
