package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/mark3labs/mcp-go/server"

	"github.com/vkhanhqui/figma-mcp-go/internal"
)

var version = "dev"

var logger = log.New(os.Stderr, "", 0)

func main() {
	ip := flag.String("ip", "127.0.0.1", "daemon IP address")
	port := flag.Int("port", 1994, "daemon port")
	daemonPath := flag.String("daemon", "", "path to figma-helper-daemon.exe")
	cleanupSiblings := flag.Bool("cleanup-siblings", true, "stop older adapter processes started by the same parent")
	idleTimeout := flag.Duration("idle-timeout", 0, "exit adapter after this duration without active tool calls; 0 disables")
	flag.Parse()

	if *cleanupSiblings {
		cleanupSiblingAdapters()
	}

	parsedIP := net.ParseIP(*ip)
	if parsedIP == nil {
		logger.Fatalf("invalid IP address: %q", *ip)
	}

	baseURL := fmt.Sprintf("http://%s:%d", *ip, *port)
	follower := internal.NewFollower(baseURL)
	if !follower.Ping(context.Background()) {
		path := *daemonPath
		if path == "" {
			resolved, err := defaultDaemonPath()
			if err != nil {
				logger.Fatalf("resolve daemon path: %v", err)
			}
			path = resolved
		}

		if err := startDaemon(path, *ip, *port); err != nil {
			logger.Fatalf("start daemon: %v", err)
		}

		if !waitForDaemon(follower, 5*time.Second) {
			logger.Fatalf("daemon did not become healthy at %s", baseURL)
		}
	}

	node := internal.NewNode(*ip, *port, version)
	node.BecomeFollower()
	if *idleTimeout > 0 {
		var activeRequests int64
		var lastActivityUnix int64
		atomic.StoreInt64(&lastActivityUnix, time.Now().UnixNano())
		node.SetActivityHooks(func() {
			atomic.AddInt64(&activeRequests, 1)
			atomic.StoreInt64(&lastActivityUnix, time.Now().UnixNano())
		}, func() {
			atomic.StoreInt64(&lastActivityUnix, time.Now().UnixNano())
			atomic.AddInt64(&activeRequests, -1)
		})
		startIdleExitWatchdog(*idleTimeout, &activeRequests, &lastActivityUnix)
	}
	node.SetFollowerRecovery(func(ctx context.Context) error {
		if follower.Ping(ctx) {
			return nil
		}
		path := *daemonPath
		if path == "" {
			resolved, err := defaultDaemonPath()
			if err != nil {
				return fmt.Errorf("resolve daemon path: %w", err)
			}
			path = resolved
		}
		if err := startDaemon(path, *ip, *port); err != nil {
			return fmt.Errorf("start daemon: %w", err)
		}
		if !waitForDaemon(follower, 10*time.Second) {
			return fmt.Errorf("daemon did not become healthy at %s", baseURL)
		}
		return nil
	})

	logger.Printf("Starting figma-mcp-adapter %s -> %s", version, baseURL)

	s := server.NewMCPServer("figma-mcp-go", version)
	internal.RegisterTools(s, node)
	internal.RegisterPrompts(s)

	if err := server.ServeStdio(s); err != nil {
		logger.Fatalf("mcp serve: %v", err)
	}
}

func cleanupSiblingAdapters() {
	exe, err := os.Executable()
	if err != nil {
		logger.Printf("cleanup siblings: resolve executable: %v", err)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	script := `
$currentPid = [int]$env:FIGMA_MCP_ADAPTER_PID
$parentPid = [int]$env:FIGMA_MCP_ADAPTER_PARENT_PID
$exePath = $env:FIGMA_MCP_ADAPTER_EXE
Get-CimInstance Win32_Process -Filter "Name='figma-mcp-adapter.exe'" |
  Where-Object {
    $_.ProcessId -ne $currentPid -and
    $_.ParentProcessId -eq $parentPid -and
    $_.ExecutablePath -eq $exePath
  } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
`
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.Env = append(os.Environ(),
		fmt.Sprintf("FIGMA_MCP_ADAPTER_PID=%d", os.Getpid()),
		fmt.Sprintf("FIGMA_MCP_ADAPTER_PARENT_PID=%d", os.Getppid()),
		fmt.Sprintf("FIGMA_MCP_ADAPTER_EXE=%s", exe),
	)
	if err := cmd.Run(); err != nil {
		logger.Printf("cleanup siblings: %v", err)
	}
}

func startIdleExitWatchdog(timeout time.Duration, activeRequests *int64, lastActivityUnix *int64) {
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			if atomic.LoadInt64(activeRequests) > 0 {
				continue
			}
			last := time.Unix(0, atomic.LoadInt64(lastActivityUnix))
			if time.Since(last) >= timeout {
				logger.Printf("adapter idle for %s; exiting", timeout)
				os.Exit(0)
			}
		}
	}()
}

func defaultDaemonPath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(exe), "figma-helper-daemon.exe"), nil
}

func startDaemon(path, ip string, port int) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}

	cmd := exec.Command(path, "-ip", ip, "-port", fmt.Sprintf("%d", port))
	cmd.Stdout = nil
	cmd.Stderr = nil
	return cmd.Start()
}

func waitForDaemon(follower *internal.Follower, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if follower.Ping(context.Background()) {
			return true
		}
		time.Sleep(150 * time.Millisecond)
	}
	return false
}
