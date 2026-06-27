package internal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
)

var leaderLogger = log.New(os.Stderr, "[leader] ", 0)

// Leader owns the WebSocket bridge to the Figma plugin and exposes
// HTTP endpoints for health checks and follower RPC proxying.
//
// Endpoints:
//
//	/ws          — WebSocket upgrade for the full MCP Figma plugin
//	/trackman-ws — WebSocket upgrade for the TrackMan Figma bridge plugin
//	/ping        — Health check (GET)
//	/status      — Detailed helper status (GET)
//	/rpc         — JSON RPC for follower tool calls (POST)
type Leader struct {
	ip             string
	port           int
	bridge         *Bridge
	trackManBridge *Bridge
	server         *http.Server
	version        string
}

// NewLeader creates a Leader. Call Start() to bind the ip:port.
func NewLeader(ip string, port int, version string) *Leader {
	return &Leader{
		ip:             ip,
		port:           port,
		bridge:         NewBridge(),
		trackManBridge: NewBridge(),
		version:        version,
	}
}

// GetBridge returns the underlying Bridge so Node can use it directly.
func (l *Leader) GetBridge() *Bridge {
	return l.bridge
}

// Start binds the port and begins serving. Returns an error immediately
// if the port is already in use (EADDRINUSE → caller detects another leader).
func (l *Leader) Start() error {
	ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", l.ip, l.port))
	if err != nil {
		return err // includes EADDRINUSE
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/ping", l.handlePing)
	mux.HandleFunc("/status", l.handleStatus)
	mux.HandleFunc("/rpc", l.handleRPC)
	mux.HandleFunc("/ws", l.handleWS)
	mux.HandleFunc("/trackman-ws", l.handleTrackManWS)
	NewTrackManProxy(l.trackManBridge, l.trackManBridge).Register(mux)

	srv := &http.Server{Handler: mux}
	l.server = srv

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			leaderLogger.Printf("serve error: %v", err)
		}
	}()

	leaderLogger.Printf("listening on %s:%d", l.ip, l.port)
	return nil
}

// Stop shuts down the HTTP server and closes the bridge.
func (l *Leader) Stop() {
	if l.server != nil {
		l.server.Shutdown(context.Background())
		l.server = nil
	}
	l.bridge.Close()
	l.trackManBridge.Close()
}

// handlePing responds to health checks from followers.
func (l *Leader) handlePing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	err := json.NewEncoder(w).Encode(map[string]interface{}{
		"service": "figma-mcp-go",
		"status":  "ok",
		"version": l.version,
	})
	if err != nil {
		leaderLogger.Printf("encode ping response error: %v", err)
	}
}

// handleStatus returns detailed process status for diagnostics.
func (l *Leader) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	err := json.NewEncoder(w).Encode(map[string]interface{}{
		"service":                 "figma-mcp-go",
		"status":                  "ok",
		"version":                 l.version,
		"role":                    "leader",
		"rpcExportRoute":          "mcp_get_screenshot",
		"mcpPluginConnected":      l.bridge.IsConnected(),
		"trackmanPluginConnected": l.trackManBridge.IsConnected(),
		"mcpBridge":               l.bridge.Status(),
		"trackmanBridge":          l.trackManBridge.Status(),
	})
	if err != nil {
		leaderLogger.Printf("encode status response error: %v", err)
	}
}

// handleWS upgrades the connection to WebSocket for the Figma plugin.
func (l *Leader) handleWS(w http.ResponseWriter, r *http.Request) {
	l.bridge.HandleUpgrade(w, r)
}

// handleTrackManWS upgrades the connection to WebSocket for the TrackMan Figma bridge plugin.
func (l *Leader) handleTrackManWS(w http.ResponseWriter, r *http.Request) {
	l.trackManBridge.HandleUpgrade(w, r)
}

// handleRPC handles JSON RPC calls from follower processes.
func (l *Leader) handleRPC(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(r.Body)
	if err != nil {
		l.sendJSON(w, http.StatusBadRequest, RPCResponse{Error: "failed to read body"})
		return
	}

	var req RPCRequest
	if err := json.Unmarshal(body, &req); err != nil {
		l.sendJSON(w, http.StatusBadRequest, RPCResponse{Error: "invalid JSON"})
		return
	}

	leaderLogger.Printf("rpc %s nodeIDs=%v from %s", req.Tool, req.NodeIDs, r.RemoteAddr)

	if validationErr := ValidateRPC(req.Tool, req.NodeIDs, req.Params); validationErr != "" {
		leaderLogger.Printf("rpc %s validation error: %s", req.Tool, validationErr)
		l.sendJSON(w, http.StatusBadRequest, RPCResponse{Error: validationErr})
		return
	}

	resp, err := l.bridge.Send(r.Context(), req.Tool, req.NodeIDs, req.Params)
	if err != nil {
		leaderLogger.Printf("rpc %s bridge error: %v", req.Tool, err)
		l.sendJSON(w, http.StatusOK, RPCResponse{Error: err.Error()})
		return
	}

	if resp.Error != "" {
		leaderLogger.Printf("rpc %s plugin error: %s", req.Tool, resp.Error)
		l.sendJSON(w, http.StatusOK, RPCResponse{Error: resp.Error})
		return
	}

	l.sendJSON(w, http.StatusOK, RPCResponse{Data: resp.Data})
}

func (l *Leader) sendJSON(w http.ResponseWriter, status int, body RPCResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		leaderLogger.Printf("encode response error: %v", err)
	}
}
