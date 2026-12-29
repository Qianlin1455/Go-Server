package tracemcp

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Run keeps stdout exclusively for JSON-RPC in stdio mode. Maintenance
// commands have no MCP session and print metadata only.
func Run(ctx context.Context, args []string) error {
	mode := ""
	if len(args) > 0 {
		mode = args[0]
	}
	if len(args) > 1 || (mode != "" && mode != "list" && mode != "flush") {
		return errors.New("usage: trace-mcp [list|flush]")
	}
	c, err := configuration(mode == "list")
	if err != nil {
		return err
	}
	s, err := openStore(c, mode == "list")
	if err != nil {
		return err
	}
	defer s.close()
	q := &queue{store: s, api: newAPI(c), log: slog.New(slog.NewJSONHandler(os.Stderr, nil)), lastDepth: -1}
	q.reportDepth()
	if mode != "" {
		if mode == "flush" {
			q.drain(ctx, true)
		}
		view := make([]result, 0, len(q.pending))
		for _, r := range q.pending {
			view = append(view, q.waiting(r.Operation, r))
		}
		if err := json.NewEncoder(os.Stdout).Encode(view); err != nil {
			return err
		}
		if mode == "flush" && len(view) > 0 {
			return errors.New("pending records remain, inspect their codes")
		}
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); q.recoverPending(ctx) }()
	defer func() { cancel(); <-done }()
	if err := newServer(c.token, q.submit).Run(ctx, &mcp.StdioTransport{MaxLineLength: 128 << 10}); err != nil && ctx.Err() == nil {
		return errors.New("MCP session failed")
	}
	return nil
}
