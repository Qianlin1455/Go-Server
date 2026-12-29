// Package tracetest builds deterministic event streams for tests and benchmarks.
package tracetest

import (
	"fmt"

	"GoServer/internal/trace"
)

// History returns exactly n events. Each group grows the graph, so an increase
// in history length also increases the number of stored nodes and edges.
func History(n int) []trace.Event {
	if n < 2 {
		panic("history needs start and finish events")
	}
	events := make([]trace.Event, 0, n)
	add := func(kind trace.EventType, payload trace.Payload) {
		events = append(events, trace.Event{
			Version: trace.ProtocolVersion, Type: kind, Payload: payload,
			OperationID: trace.OperationID(fmt.Sprintf("bench-%06d", len(events)+1)),
		})
	}
	add(trace.EventSessionStarted, trace.SessionStarted{Title: "调查调用链", Agent: "benchmark"})
	for i := 0; len(events) < n-1; i++ {
		id := func(prefix string) trace.NodeID { return trace.NodeID(fmt.Sprintf("%s-%d", prefix, i)) }
		feature, api, symbol, file := id("feature"), id("api"), id("symbol"), id("file")
		path := fmt.Sprintf("internal/service/module_%d.go", i)
		action := trace.FileActionRead
		first, last := uint32(15), uint32(31)
		add(trace.EventNodeAdded, trace.NodeAdded{ID: feature, ParentID: trace.RootNodeID, Kind: trace.NodeKindFeature, Label: "调查模块"})
		add(trace.EventNodeAdded, trace.NodeAdded{ID: api, ParentID: feature, Kind: trace.NodeKindAPI, Label: "POST /api/ask"})
		add(trace.EventNodeAdded, trace.NodeAdded{ID: symbol, ParentID: feature, Kind: trace.NodeKindSymbol, Label: "AskService.Ask"})
		add(trace.EventNodeAdded, trace.NodeAdded{ID: file, ParentID: symbol, Kind: trace.NodeKindFile, Label: path,
			Path: &path, Action: &action, LineStart: &first, LineEnd: &last})
		add(trace.EventEdgeAdded, trace.EdgeAdded{From: api, To: symbol, Kind: trace.EdgeKindCalls, LocationID: &file})
		add(trace.EventCheckReported, trace.CheckReported{NodeID: feature, Name: "go test", Result: trace.CheckResultPassed, Summary: "模块测试通过"})
		add(trace.EventNodeStatusChanged, trace.NodeStatusChanged{ID: feature, Status: trace.NodeStatusDone})
	}
	events = events[:n-1]
	add(trace.EventSessionFinished, trace.SessionFinished{Outcome: trace.SessionStatusCompleted, Summary: "调查结束"})
	return events
}
