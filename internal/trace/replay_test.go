package trace

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func decodedDemo(t *testing.T) []Event {
	t.Helper()
	raw := demoEvents(t)
	events := make([]Event, len(raw))
	for i, data := range raw {
		event, err := DecodeEvent(data)
		if err != nil {
			t.Fatalf("decode demo event %d: %v", i+1, err)
		}
		events[i] = event
	}
	return events
}

func mustReplay(t *testing.T, events []Event) SessionState {
	t.Helper()
	state, err := Replay(events)
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestReplayDemo(t *testing.T) {
	events := decodedDemo(t)
	six := mustReplay(t, events[:6])
	if six.LastSeq != 6 || len(six.Nodes) != 6 || len(six.Edges) != 5 {
		t.Fatalf("after six reports: %+v", six)
	}
	for _, edge := range six.Edges {
		if edge.Kind != EdgeKindContains {
			t.Fatalf("unexpected edge before demo-07: %+v", edge)
		}
	}
	seven, err := Apply(six, events[6])
	if err != nil {
		t.Fatal(err)
	}
	want := Edge{From: "ask-api", To: "ask-service", Kind: EdgeKindCalls, LocationID: "handler-file", SourceSeq: 7}
	if len(seven.Edges) != 6 || seven.Edges[5] != want || seven.LastSeq != 7 {
		t.Fatalf("after demo-07: %+v", seven)
	}
	if !reflect.DeepEqual(seven, mustReplay(t, events[:7])) {
		t.Fatal("incremental and full projections differ at event 7")
	}
	if file := seven.Nodes[want.LocationID]; file.Path != "internal/handler/ask_handler.go" || file.LineStart != 86 || file.LineEnd != 86 {
		t.Fatalf("wrong call location: %+v", file)
	}

	final := mustReplay(t, events)
	if final.LastSeq != 10 || final.Status != SessionStatusCompleted || len(final.Nodes) != 6 ||
		len(final.Edges) != 6 || final.Nodes["evidence"].Status != NodeStatusDone {
		t.Fatalf("unexpected final state: %+v", final)
	}
	if len(final.Checks) != 1 || final.Checks[0].Result != CheckResultNotRun || final.Checks[0].SourceSeq != 8 {
		t.Fatalf("finish lost the original check: %+v", final.Checks)
	}
}

func TestReplayInvalidReference(t *testing.T) {
	events := decodedDemo(t)
	// Skip demo-02, which creates the parent of the API in demo-03.
	invalid, err := Replay([]Event{events[0], events[2]})
	if !errors.Is(err, ErrInvalidReference) || !strings.Contains(err.Error(), "event 2") || !reflect.DeepEqual(invalid, SessionState{}) {
		t.Fatalf("want missing reference at input position 2, got %v", err)
	}
	before := mustReplay(t, events[:1])
	got, err := Apply(before, events[2])
	want := mustReplay(t, events[:1])
	if !errors.Is(err, ErrInvalidReference) || !reflect.DeepEqual(before, want) || !reflect.DeepEqual(got, want) {
		t.Fatalf("rejected event changed state: %+v, %v", got, err)
	}
}

func TestReplayAfterFinish(t *testing.T) {
	events := decodedDemo(t)
	extra := events[7]
	extra.OperationID = "new-check"
	if _, err := Replay(append(events, extra)); !errors.Is(err, ErrSessionClosed) {
		t.Fatalf("want closed session, got %v", err)
	}
}
