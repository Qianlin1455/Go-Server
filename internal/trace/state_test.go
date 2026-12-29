package trace

import (
	"slices"
	"testing"
)

func TestOrderedNodes(t *testing.T) {
	if nodes := (SessionState{}).OrderedNodes(); len(nodes) != 0 {
		t.Fatalf("empty session has nodes: %v", nodes)
	}
	// Use a gap and a tie to catch ordering by ID alone or by map traversal.
	want := []Node{
		{ID: RootNodeID, CreatedSeq: 1},
		{ID: "z", CreatedSeq: 2},
		{ID: "a", CreatedSeq: 5},
		{ID: "b", CreatedSeq: 5},
	}
	for _, order := range [][]int{{0, 1, 2, 3}, {3, 2, 1, 0}, {2, 0, 3, 1}} {
		state := SessionState{Nodes: make(map[NodeID]Node)}
		for _, i := range order {
			state.Nodes[want[i].ID] = want[i]
		}
		got := state.OrderedNodes()
		if !slices.Equal(got, want) {
			t.Fatalf("inserted in order %v: got %+v, want %+v", order, got, want)
		}
		got[0].Label = "edited"
		if !slices.Equal(state.OrderedNodes(), want) {
			t.Fatal("editing the returned list changed the snapshot")
		}
	}
}
