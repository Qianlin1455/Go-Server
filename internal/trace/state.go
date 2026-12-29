package trace

// SessionState is the projection of one ordered event stream through LastSeq.
// The root label holds the session title. Its status comes from the session.
type SessionState struct {
	Agent   string
	TaskID  *uint64
	Status  SessionStatus
	Summary string
	LastSeq uint64

	Nodes  map[NodeID]Node
	Edges  []Edge
	Checks []Check // Keep every report in order, including repeated checks.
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
