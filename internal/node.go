package internal

import (
	"context"
	"fmt"
	"log"
	"os"
	"sync"
)

var nodeLogger = log.New(os.Stderr, "[node] ", 0)

// Node dynamically routes MCP tool calls to either the Leader bridge
// or the Follower HTTP proxy, depending on the current role.
type Node struct {
	mu              sync.RWMutex
	role            Role
	ip              string
	port            int
	leader          *Leader
	follower        *Follower
	version         string
	recoverFollower func(context.Context) error
	activityStart   func()
	activityDone    func()
}

// NewNode creates a Node in the Unknown role.
func NewNode(ip string, port int, version string) *Node {
	return &Node{
		ip:       ip,
		port:     port,
		role:     RoleUnknown,
		version:  version,
		follower: NewFollower(fmt.Sprintf("http://%s:%d", ip, port)),
	}
}

// Role returns the current role.
func (n *Node) Role() Role {
	n.mu.RLock()
	defer n.mu.RUnlock()
	return n.role
}

// RoleName returns a human-readable role string.
func (n *Node) RoleName() string {
	switch n.Role() {
	case RoleLeader:
		return "LEADER"
	case RoleFollower:
		return "FOLLOWER"
	default:
		return "UNKNOWN"
	}
}

// SetFollowerRecovery installs an optional callback used by stdio adapters to
// restore the shared helper if it was stopped while the adapter stayed alive.
func (n *Node) SetFollowerRecovery(recover func(context.Context) error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.recoverFollower = recover
}

// SetActivityHooks installs optional callbacks fired around every tool request.
func (n *Node) SetActivityHooks(start, done func()) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.activityStart = start
	n.activityDone = done
}

// Send routes a request to the appropriate backend.
func (n *Node) Send(ctx context.Context, tool string, nodeIDs []string, params map[string]interface{}) (BridgeResponse, error) {
	n.mu.RLock()
	role := n.role
	leader := n.leader
	recoverFollower := n.recoverFollower
	activityStart := n.activityStart
	activityDone := n.activityDone
	n.mu.RUnlock()
	if activityStart != nil {
		activityStart()
	}
	if activityDone != nil {
		defer activityDone()
	}

	// Normalize hyphen-format node IDs that LLMs sometimes produce.
	for i, id := range nodeIDs {
		nodeIDs[i] = NormalizeNodeID(id)
	}
	// Normalize common param keys that contain node IDs.
	for _, key := range []string{"nodeId", "parentId"} {
		if v, ok := params[key].(string); ok {
			params[key] = NormalizeNodeID(v)
		}
	}

	nodeLogger.Printf("tool=%s role=%s nodeIDs=%v", tool, n.RoleName(), nodeIDs)

	if role == RoleLeader && leader != nil {
		return leader.GetBridge().Send(ctx, tool, nodeIDs, params)
	}
	resp, err := n.follower.Send(ctx, tool, nodeIDs, params)
	if err == nil || recoverFollower == nil || n.follower.Ping(ctx) {
		return resp, err
	}
	nodeLogger.Printf("follower unavailable; attempting recovery")
	if recoverErr := recoverFollower(ctx); recoverErr != nil {
		nodeLogger.Printf("follower recovery failed: %v", recoverErr)
		return resp, err
	}
	return n.follower.Send(ctx, tool, nodeIDs, params)
}

// BecomeLeader attempts to bind the port and transition to Leader role.
// Returns an error if the port is already in use.
func (n *Node) BecomeLeader() error {
	n.mu.Lock()
	defer n.mu.Unlock()

	if n.role == RoleLeader {
		return nil
	}

	leader := NewLeader(n.ip, n.port, n.version)
	if err := leader.Start(); err != nil {
		return err
	}

	n.leader = leader
	n.role = RoleLeader
	nodeLogger.Printf("became LEADER")
	return nil
}

// BecomeFollower transitions to Follower role, stopping the leader if running.
func (n *Node) BecomeFollower() {
	n.mu.Lock()
	defer n.mu.Unlock()

	if n.role == RoleFollower {
		return
	}

	if n.leader != nil {
		n.leader.Stop()
		n.leader = nil
	}

	n.role = RoleFollower
	nodeLogger.Printf("became FOLLOWER")
}

// Stop shuts down the node regardless of role.
func (n *Node) Stop() {
	n.mu.Lock()
	defer n.mu.Unlock()

	if n.leader != nil {
		n.leader.Stop()
		n.leader = nil
	}
	n.role = RoleUnknown
}
