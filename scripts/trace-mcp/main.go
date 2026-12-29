// Command trace-call exercises the same stdio transport as an MCP host.
// It consumes one JSON object per line. With a tool name, each line contains
// its arguments. Without a name, each line is {"name":..., "arguments":...}.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "trace-call:", err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) < 2 || len(os.Args) > 3 {
		return errors.New("usage: trace-call <trace-mcp executable> [tool name]")
	}
	cmd := exec.Command(os.Args[1])
	cmd.Stderr = os.Stderr
	client := mcp.NewClient(&mcp.Implementation{Name: "trace-call", Version: "1.0.0"}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	session, err := client.Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		return errors.New("cannot initialize trace-mcp")
	}
	defer session.Close()
	if _, err := session.ListTools(ctx, nil); err != nil {
		return errors.New("cannot discover tools")
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(nil, 128<<10)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var call struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if len(os.Args) == 3 {
			call.Name, call.Arguments = os.Args[2], input.Bytes()
		} else if err := json.Unmarshal(input.Bytes(), &call); err != nil {
			return errors.New("expected one JSON call per line")
		}
		if !json.Valid(call.Arguments) {
			return errors.New("expected JSON arguments")
		}
		deadline, done := context.WithTimeout(context.Background(), 20*time.Second)
		result, err := session.CallTool(deadline, &mcp.CallToolParams{Name: call.Name, Arguments: call.Arguments})
		done()
		if err != nil {
			return errors.New("MCP call failed")
		}
		if err := output.Encode(result.StructuredContent); err != nil {
			return err
		}
		if result.IsError {
			return errors.New("see tool error above")
		}
	}
	return input.Err()
}
