// Package trace defines the v1 Agent event protocol and its in-memory task map.
package trace

type NodeID string
type OperationID string

const (
	ProtocolVersion        = 1
	RootNodeID      NodeID = "root"

	MaxOperationIDLength = 64  // ASCII
	MaxTitleLength       = 200 // Unicode code points
	MaxSummaryBytes      = 2 << 10
	MaxEventBytes        = 32 << 10
)

type EventType string

const (
	EventSessionStarted    EventType = "session.started"
	EventNodeAdded         EventType = "node.added"
	EventEdgeAdded         EventType = "edge.added"
	EventNodeStatusChanged EventType = "node.status_changed"
	EventCheckReported     EventType = "check.reported"
	EventSessionFinished   EventType = "session.finished"
)

type SessionStatus string

const (
	SessionStatusRunning   SessionStatus = "running"
	SessionStatusCompleted SessionStatus = "completed"
	SessionStatusFailed    SessionStatus = "failed"
	SessionStatusCancelled SessionStatus = "cancelled"
)

type NodeKind string

const (
	NodeKindFeature NodeKind = "feature"
	NodeKindAPI     NodeKind = "api"
	NodeKindSymbol  NodeKind = "symbol"
	NodeKindFile    NodeKind = "file"
)

type NodeStatus string

const (
	NodeStatusRunning NodeStatus = "running"
	NodeStatusBlocked NodeStatus = "blocked"
	NodeStatusDone    NodeStatus = "done"
)

type EdgeKind string

const (
	EdgeKindContains EdgeKind = "contains" // Derived from parent_id, never reported directly.
	EdgeKindCalls    EdgeKind = "calls"
	EdgeKindImports  EdgeKind = "imports"
)

type CheckResult string

const (
	CheckResultPassed CheckResult = "passed"
	CheckResultFailed CheckResult = "failed"
	CheckResultNotRun CheckResult = "not_run"
)

type FileAction string

const (
	FileActionRead   FileAction = "read"
	FileActionCreate FileAction = "create"
	FileActionModify FileAction = "modify"
	FileActionDelete FileAction = "delete"
)
