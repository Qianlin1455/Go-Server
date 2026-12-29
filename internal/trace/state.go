package trace

import (
	"cmp"
	"maps"
	"slices"
)

// SessionState is the projection of one ordered event stream through LastSeq.
// The root label holds the session title. Its status comes from the session.
type SessionState struct {
	Agent       string
	TaskID      *uint64
	ImportJobID *uint64
	Status      SessionStatus
	Summary     string
	LastSeq     uint64

	Nodes  map[NodeID]Node
	Edges  []Edge  // First appearance order, including derived contains edges.
	Checks []Check // Keep every report in order, including repeated checks.
}

// OrderedNodes returns a separate list in creation order for snapshot output.
// IDs break ties so even manually constructed states have a stable order.
func (s SessionState) OrderedNodes() []Node {
	return slices.SortedFunc(maps.Values(s.Nodes), func(a, b Node) int {
		if order := cmp.Compare(a.CreatedSeq, b.CreatedSeq); order != 0 {
			return order
		}
		return cmp.Compare(a.ID, b.ID)
	})
}

// NodeKindRoot is created by session.started only.
const NodeKindRoot NodeKind = "root"

type Node struct {
	ID         NodeID
	ParentID   NodeID
	Kind       NodeKind
	Label      string
	Status     NodeStatus // Only features have an independent lifecycle.
	CreatedSeq uint64

	Path      string
	Action    FileAction
	LineStart uint32 // Both lines are zero when no range was reported.
	LineEnd   uint32
}

// Edge records the event that introduced the relationship. For contains,
// SourceSeq points to the child node's creation event.
type Edge struct {
	From       NodeID
	To         NodeID
	Kind       EdgeKind
	LocationID NodeID
	SourceSeq  uint64
}

type Check struct {
	NodeID    NodeID
	Name      string
	Result    CheckResult
	Summary   string
	SourceSeq uint64
}
