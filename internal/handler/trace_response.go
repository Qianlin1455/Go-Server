package handler

import (
	"encoding/json"
	"strconv"
	"time"

	"GoServer/internal/model"
	"GoServer/internal/trace"
)

func traceNumber(id uint64) string { return strconv.FormatUint(id, 10) }

type sessionView struct {
	ID          string              `json:"id"`
	ProjectID   uint64              `json:"project_id,string"`
	TaskID      *uint64             `json:"task_id,string,omitempty"`
	ImportJobID *uint64             `json:"import_job_id,string,omitempty"`
	RevisionSHA *string             `json:"revision_sha,omitempty"`
	Title       string              `json:"title"`
	Agent       string              `json:"agent"`
	Status      trace.SessionStatus `json:"status"`
	LastSeq     uint64              `json:"last_seq,string"`
	StartedAt   time.Time           `json:"started_at"`
	UpdatedAt   time.Time           `json:"updated_at"`
	EndedAt     *time.Time          `json:"ended_at,omitempty"`
}

func viewSession(s model.TraceSession) sessionView {
	return sessionView{ID: s.ID, ProjectID: s.ProjectID, TaskID: s.TaskID, ImportJobID: s.ImportJobID,
		RevisionSHA: s.RevisionSHA, Title: s.Title, Agent: s.Agent, Status: s.Status, LastSeq: s.LastSeq,
		StartedAt: s.StartedAt, UpdatedAt: s.UpdatedAt, EndedAt: s.EndedAt}
}

type eventView struct {
	Version     int               `json:"v"`
	OperationID trace.OperationID `json:"operation_id"`
	Type        trace.EventType   `json:"type"`
	Payload     any               `json:"payload"`
	Seq         uint64            `json:"seq,string"`
	CreatedAt   time.Time         `json:"created_at"`
}

// Keep input numeric IDs exact. Both SSE and paginated reads use this view.
func viewEvent(e model.TraceEvent) (eventView, error) {
	row := eventView{Version: e.Version, OperationID: e.OperationID, Type: e.Type, Seq: e.Seq, CreatedAt: e.CreatedAt, Payload: json.RawMessage(e.Payload)}
	if e.Type == trace.EventSessionStarted {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(e.Payload), &fields); err != nil {
			return eventView{}, err
		}
		for _, key := range []string{"task_id", "import_job_id"} {
			if value, ok := fields[key]; ok {
				var id uint64
				if err := json.Unmarshal(value, &id); err != nil {
					return eventView{}, err
				}
				fields[key] = json.RawMessage(strconv.Quote(traceNumber(id)))
			}
		}
		row.Payload = fields
	}
	return row, nil
}

type nodeView struct {
	ID         trace.NodeID     `json:"id"`
	Kind       trace.NodeKind   `json:"kind"`
	ParentID   trace.NodeID     `json:"parent_id,omitempty"`
	Label      string           `json:"label"`
	Status     trace.NodeStatus `json:"status,omitempty"`
	CreatedSeq uint64           `json:"created_seq,string"`
	Path       string           `json:"path,omitempty"`
	Action     trace.FileAction `json:"action,omitempty"`
	LineStart  uint32           `json:"line_start,omitempty"`
	LineEnd    uint32           `json:"line_end,omitempty"`
}
type edgeView struct {
	From       trace.NodeID   `json:"from"`
	To         trace.NodeID   `json:"to"`
	Kind       trace.EdgeKind `json:"kind"`
	LocationID trace.NodeID   `json:"location_id,omitempty"`
	SourceSeq  uint64         `json:"source_seq,string"`
}
type checkView struct {
	NodeID    trace.NodeID      `json:"node_id"`
	Name      string            `json:"name"`
	Result    trace.CheckResult `json:"result"`
	Summary   string            `json:"summary"`
	SourceSeq uint64            `json:"source_seq,string"`
}
type graphView struct {
	Nodes       []nodeView          `json:"nodes"`
	Edges       []edgeView          `json:"edges"`
	Checks      []checkView         `json:"checks"`
	Status      trace.SessionStatus `json:"status"`
	AsOf        uint64              `json:"as_of_seq,string"`
	Summary     string              `json:"summary,omitempty"`
	Agent       string              `json:"agent"`
	TaskID      *uint64             `json:"task_id,string,omitempty"`
	ImportJobID *uint64             `json:"import_job_id,string,omitempty"`
	RevisionSHA *string             `json:"revision_sha,omitempty"`
}

func viewGraph(st trace.SessionState, header *model.TraceSession) graphView {
	g := graphView{Status: st.Status, AsOf: st.LastSeq, Summary: st.Summary, Agent: st.Agent, TaskID: st.TaskID,
		ImportJobID: header.ImportJobID, RevisionSHA: header.RevisionSHA,
		Nodes: make([]nodeView, 0, len(st.Nodes)), Edges: make([]edgeView, 0, len(st.Edges)), Checks: make([]checkView, 0, len(st.Checks))}
	for _, n := range st.OrderedNodes() {
		g.Nodes = append(g.Nodes, nodeView{ID: n.ID, Kind: n.Kind, ParentID: n.ParentID, Label: n.Label, Status: n.Status, CreatedSeq: n.CreatedSeq, Path: n.Path, Action: n.Action, LineStart: n.LineStart, LineEnd: n.LineEnd})
	}
	for _, e := range st.Edges {
		g.Edges = append(g.Edges, edgeView(e))
	}
	for _, c := range st.Checks {
		g.Checks = append(g.Checks, checkView(c))
	}
	return g
}
