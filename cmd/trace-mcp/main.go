// Command trace-mcp speaks MCP over stdio by default.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"

	"GoServer/internal/tracemcp"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := tracemcp.Run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "trace-mcp:", err)
		os.Exit(1)
	}
}
