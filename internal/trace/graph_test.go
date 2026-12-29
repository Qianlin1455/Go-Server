package trace

import (
	"errors"
	"reflect"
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
	for _, edge := range state.Edges {
		n := state.Nodes[edge.To]
		if edge.Kind != EdgeKindContains || edge.From != n.ParentID || edge.SourceSeq != n.CreatedSeq ||
			state.Nodes[edge.From].CreatedSeq >= n.CreatedSeq {
			t.Fatalf("bad hierarchy edge: %+v", edge)
		}
	}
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

func TestRejectInvalidGraphChange(t *testing.T) {
	events := decodedDemo(t)
	state := mustReplay(t, events[:6])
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
			got, err := Apply(state, testEvent(tc.id, tc.payload))
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(got, state) {
				t.Fatalf("want unchanged graph and %v, got %+v, %v", tc.want, got, err)
			}
		})
	}
}
