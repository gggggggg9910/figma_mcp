package main

import (
	"context"
	"flag"
	"log"
	"net"
	"os"
	"os/signal"
	"syscall"

	"github.com/vkhanhqui/figma-mcp-go/internal"
)

var version = "dev"

var logger = log.New(os.Stderr, "", 0)

func main() {
	ip := flag.String("ip", "127.0.0.1", "IP address to listen on")
	port := flag.Int("port", 1994, "port to listen on")
	flag.Parse()

	parsedIP := net.ParseIP(*ip)
	if parsedIP == nil {
		logger.Fatalf("invalid IP address: %q", *ip)
	}
	if !parsedIP.IsLoopback() {
		logger.Printf("WARNING: binding to %s — server will be reachable from the network with no authentication", *ip)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	leader := internal.NewLeader(*ip, *port, version)
	if err := leader.Start(); err != nil {
		logger.Fatalf("daemon start: %v", err)
	}
	defer leader.Stop()

	logger.Printf("Starting figma-helper-daemon %s on %s:%d", version, *ip, *port)
	<-ctx.Done()
	logger.Printf("Shutting down...")
}
