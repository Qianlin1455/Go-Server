package trace

import (
	"maps"
	"reflect"
	"slices"
	"testing"
)

func TestProjectGraph(t *testing.T) {
	events := decodedDemo(t)
	state := mustReplay(t, events[:6])
	file := state.Nodes["service-file"]
	if file.Path != "internal/service/ask_service.go" || file.Action != FileActionRead ||
		file.LineStart != 40 || file.LineEnd != 63 || file.CreatedSeq != 6 {
		t.Fatalf("unexpected file: %+v", file)
	}
	if state.Nodes["evidence"].Status != NodeStatusRunning || state.Nodes["ask-api"].Status != "" {
		t.Fatal("only the feature should have its own status")
	}
	assertHierarchy(t, state)
	duplicate := events[6]
	duplicate.OperationID = "another-report"
	first := mustApply(t, state, events[6])
	second := mustApply(t, first, duplicate)
	if second.LastSeq != 8 || !reflect.DeepEqual(first.Edges, second.Edges) || len(second.Edges) != 6 {
		t.Fatalf("duplicate changed visible edges: %+v", second)
	}
	other := NodeID("service-file")
	more := []Event{
		testEvent("other-file", EdgeAdded{From: "ask-api", To: "ask-service", Kind: EdgeKindCalls, LocationID: &other}),
		testEvent("other-kind", EdgeAdded{From: "ask-api", To: "ask-service", Kind: EdgeKindImports, LocationID: &other}),
		testEvent("reverse", EdgeAdded{From: "ask-service", To: "ask-api", Kind: EdgeKindCalls}),
	}
	history := append(events[:7:7], duplicate)
	all := mustReplay(t, append(history, more...))
	if len(all.Edges) != 9 || all.Edges[5].SourceSeq != 7 || all.Edges[6].SourceSeq != 9 ||
		all.Edges[7].Kind != EdgeKindImports || all.Edges[8].To != "ask-api" {
		t.Fatalf("wrong relationship order or identity: %+v", all.Edges)
	}
}

// Every non-root node has exactly one parent, and following that parent
// strictly decreases CreatedSeq. No chain can return to its starting point.
func assertHierarchy(t *testing.T, state SessionState) {
	t.Helper()
	if root := state.Nodes[RootNodeID]; root.Kind != NodeKindRoot || root.ParentID != "" {
		t.Fatalf("missing or invalid root: %+v", root)
	}
	parents := make(map[NodeID]int)
	for _, edge := range state.Edges {
		if edge.Kind != EdgeKindContains {
			continue
		}
		parent, parentOK := state.Nodes[edge.From]
		child, childOK := state.Nodes[edge.To]
		if !parentOK || !childOK || child.ParentID != edge.From || parent.CreatedSeq >= child.CreatedSeq ||
			edge.SourceSeq != child.CreatedSeq {
			t.Fatalf("invalid hierarchy edge: %+v", edge)
		}
		parents[edge.To]++
	}
	for _, node := range state.OrderedNodes() {
		want := 1
		if node.ID == RootNodeID {
			want = 0
		}
		if parents[node.ID] != want {
			t.Fatalf("node %q has %d parents, want %d", node.ID, parents[node.ID], want)
		}
	}
}

func TestReplayCycles(t *testing.T) {
	prefix := decodedDemo(t)[:6:6]
	base := mustReplay(t, prefix)
	for _, kind := range []EdgeKind{EdgeKindCalls, EdgeKindImports} {
		t.Run(string(kind), func(t *testing.T) {
			history := append(prefix,
				testEvent("a-b", EdgeAdded{From: "ask-api", To: "ask-service", Kind: kind}),
				testEvent("b-c", EdgeAdded{From: "ask-service", To: "service-file", Kind: kind}),
				testEvent("c-a", EdgeAdded{From: "service-file", To: "ask-api", Kind: kind}),
			)
			state := mustReplay(t, history)
			assertHierarchy(t, state)
			want := []Edge{
				{From: "ask-api", To: "ask-service", Kind: kind, SourceSeq: 7},
				{From: "ask-service", To: "service-file", Kind: kind, SourceSeq: 8},
				{From: "service-file", To: "ask-api", Kind: kind, SourceSeq: 9},
			}
			if !maps.Equal(state.Nodes, base.Nodes) || !slices.Equal(state.Edges, slices.Concat(base.Edges, want)) {
				t.Fatalf("cycle lost or hierarchy changed: %+v", state)
			}
		})
	}

	// Reusing an ancestor to make it a child, or reporting contains directly,
	// must not give a producer a way to reparent the tree.
	for _, tc := range []struct {
		id      OperationID
		payload Payload
		want    error
	}{
		{"reparent", NodeAdded{ID: "evidence", Kind: NodeKindFeature, ParentID: "handler-file", Label: "again"}, ErrNodeConflict},
		{"back-edge", EdgeAdded{From: "handler-file", To: "evidence", Kind: EdgeKindContains}, ErrInvalidEvent},
	} {
		t.Run(string(tc.id), func(t *testing.T) {
			assertRejected(t, prefix, testEvent(tc.id, tc.payload), tc.want)
		})
	}
}

func TestRejectInvalidGraphChange(t *testing.T) {
	events := decodedDemo(t)
	missing, notFile := NodeID("unknown"), NodeID("ask-api")
	for _, tc := range []struct {
		id      OperationID
		payload Payload
		want    error
	}{
		{"duplicate", events[1].Payload, ErrNodeConflict},
		{"reserved", NodeAdded{ID: RootNodeID, ParentID: "evidence", Kind: NodeKindAPI, Label: "bad"}, ErrNodeConflict},
		{"self-parent", NodeAdded{ID: "new", ParentID: "new", Kind: NodeKindAPI, Label: "bad"}, ErrInvalidReference},
		{"unknown-from", EdgeAdded{From: missing, To: "ask-api", Kind: EdgeKindCalls}, ErrInvalidReference},
		{"unknown-to", EdgeAdded{From: "ask-api", To: missing, Kind: EdgeKindCalls}, ErrInvalidReference},
		{"unknown-location", EdgeAdded{From: "ask-api", To: "ask-service", Kind: EdgeKindCalls, LocationID: &missing}, ErrInvalidReference},
		{"non-file-location", EdgeAdded{From: "ask-api", To: "ask-service", Kind: EdgeKindCalls, LocationID: &notFile}, ErrInvalidReference},
	} {
		t.Run(string(tc.id), func(t *testing.T) {
			assertRejected(t, events[:6], testEvent(tc.id, tc.payload), tc.want)
		})
	}
}
