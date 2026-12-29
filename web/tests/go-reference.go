//go:build ignore

// Run from Vitest via go run tests/go-reference.go. Keep the expected projection
// independent of the browser implementation and of the HTTP transport.
package main

import (
	"encoding/json"
	"os"
	"strconv"

	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	if len(os.Args) == 2 {
		n, err := strconv.Atoi(os.Args[1])
		check(err)
		check(json.NewEncoder(os.Stdout).Encode(tracetest.History(n)))
		return
	}
	var demo struct{ Events []json.RawMessage }
	b, err := os.ReadFile("../docs/Go-Server-v2.0-trace-demo.json")
	check(err)
	check(json.Unmarshal(b, &demo))
	var events []trace.Event
	enc := json.NewEncoder(os.Stdout)
	for _, raw := range demo.Events {
		e, err := trace.DecodeEvent(raw)
		check(err)
		events = append(events, e)
		state, err := trace.Replay(events)
		check(err)
		check(enc.Encode([]any{state.OrderedNodes(), state.Edges, state.Checks, state.Status, state.LastSeq, state.Summary, state.Agent}))
	}
}
