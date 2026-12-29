package trace

// Event is a single Agent report. Session identity and server sequence
// numbers are deliberately outside the submitted JSON.
type Event struct {
	Version     int         `json:"v"`
	OperationID OperationID `json:"operation_id"`
	Type        EventType   `json:"type"`
	Payload     Payload     `json:"payload"`
}

// Payload associates each concrete report with exactly one event type.
type Payload interface {
	eventType() EventType
	validate() error
}

type SessionStarted struct {
	Title       string  `json:"title"`
	Agent       string  `json:"agent"`
	TaskID      *uint64 `json:"task_id,omitempty"`
	ImportJobID *uint64 `json:"import_job_id,omitempty"`
}

func (SessionStarted) eventType() EventType { return EventSessionStarted }

type NodeAdded struct {
	ID       NodeID   `json:"id"`
	Kind     NodeKind `json:"kind"`
	ParentID NodeID   `json:"parent_id"`
	Label    string   `json:"label"`

	// File-only fields. An omitted line number differs from an explicit zero.
	Path      *string     `json:"path,omitempty"`
	Action    *FileAction `json:"action,omitempty"`
	LineStart *uint32     `json:"line_start,omitempty"`
	LineEnd   *uint32     `json:"line_end,omitempty"`
}

func (NodeAdded) eventType() EventType { return EventNodeAdded }

type EdgeAdded struct {
	From       NodeID   `json:"from"`
	To         NodeID   `json:"to"`
	Kind       EdgeKind `json:"kind"`
	LocationID *NodeID  `json:"location_id,omitempty"`
}

func (EdgeAdded) eventType() EventType { return EventEdgeAdded }

type NodeStatusChanged struct {
	ID     NodeID     `json:"id"`
	Status NodeStatus `json:"status"`
}

func (NodeStatusChanged) eventType() EventType { return EventNodeStatusChanged }

type CheckReported struct {
	NodeID  NodeID      `json:"node_id"`
	Name    string      `json:"name"`
	Result  CheckResult `json:"result"`
	Summary string      `json:"summary"`
}

func (CheckReported) eventType() EventType { return EventCheckReported }

type SessionFinished struct {
	Outcome SessionStatus `json:"outcome"`
	Summary string        `json:"summary"`
}

func (SessionFinished) eventType() EventType { return EventSessionFinished }
