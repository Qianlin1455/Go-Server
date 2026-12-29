package trace

import (
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
)

var (
	ErrInvalidReference  = errors.New("invalid reference")
	ErrNodeConflict      = errors.New("node already exists")
	ErrInvalidTransition = errors.New("invalid transition")
	ErrSessionClosed     = errors.New("session closed")
)

// Apply returns an independent snapshot after one new event. Start with the
// zero SessionState. On failure the original state is returned unchanged.
func Apply(state SessionState, event Event) (SessionState, error) {
	p := projection{state: state}
	p.state.Nodes = maps.Clone(state.Nodes)
	p.state.Edges = slices.Clone(state.Edges)
	p.state.Checks = slices.Clone(state.Checks)
	p.state.TaskID = cloneID(state.TaskID)
	p.state.ImportJobID = cloneID(state.ImportJobID)
	if err := p.advance(event); err != nil {
		return state, err
	}
	return p.state, nil
}

// A projection owns its working state. Replay can reuse it across all events
// without copying the whole graph at each step.
type projection struct {
	state     SessionState
	seenEdges map[edgeKey]struct{}
}

func (p *projection) advance(event Event) error {
	if event.Version != ProtocolVersion || !validOperationID(event.OperationID) {
		return fmt.Errorf("%w: bad version or operation_id", ErrInvalidEvent)
	}
	switch p.state.Status {
	case "":
		if event.Type != EventSessionStarted || p.state.LastSeq != 0 {
			return fmt.Errorf("%w: session.started must be first", ErrInvalidTransition)
		}
	case SessionStatusRunning:
		if event.Type == EventSessionStarted {
			return fmt.Errorf("%w: session already started", ErrInvalidTransition)
		}
	case SessionStatusCompleted, SessionStatusFailed, SessionStatusCancelled:
		return ErrSessionClosed
	default:
		return fmt.Errorf("%w: unknown session status", ErrInvalidTransition)
	}
	if p.state.LastSeq == math.MaxUint64 {
		return fmt.Errorf("%w: sequence exhausted", ErrInvalidTransition)
	}

	var err error
	switch event.Type {
	case EventSessionStarted:
		err = applyPayload(event.Payload, p.start)
	case EventNodeAdded:
		err = applyPayload(event.Payload, p.addNode)
	case EventEdgeAdded:
		err = applyPayload(event.Payload, p.addEdge)
	case EventNodeStatusChanged:
		err = applyPayload(event.Payload, p.changeStatus)
	case EventCheckReported:
		err = applyPayload(event.Payload, p.reportCheck)
	case EventSessionFinished:
		err = applyPayload(event.Payload, p.finish)
	default:
		return fmt.Errorf("%w: unknown type", ErrInvalidEvent)
	}
	if err != nil {
		return err
	}
	p.state.LastSeq++
	return nil
}

// Events may also be built directly in Go. Check the concrete payload before
// invoking any methods, including when an interface holds a nil pointer.
func applyPayload[T Payload](payload Payload, change func(T) error) error {
	value, ok := payload.(T)
	if !ok {
		ptr, ok := any(payload).(*T)
		if !ok || ptr == nil {
			return fmt.Errorf("%w: missing or mismatched payload", ErrInvalidEvent)
		}
		value = *ptr
	}
	if err := value.validate(); err != nil {
		return fmt.Errorf("%w: payload.%v", ErrInvalidEvent, err)
	}
	return change(value)
}

func cloneID(id *uint64) *uint64 {
	if id == nil {
		return nil
	}
	value := *id
	return &value
}

func (p *projection) start(event SessionStarted) error {
	p.state = SessionState{
		Agent: event.Agent, Status: SessionStatusRunning,
		TaskID: cloneID(event.TaskID), ImportJobID: cloneID(event.ImportJobID),
		Nodes: map[NodeID]Node{
			RootNodeID: {ID: RootNodeID, Kind: NodeKindRoot, Label: event.Title, CreatedSeq: 1},
		},
	}
	return nil
}

func (p *projection) changeStatus(event NodeStatusChanged) error {
	node, exists := p.state.Nodes[event.ID]
	if !exists {
		return fmt.Errorf("%w: id %q", ErrInvalidReference, event.ID)
	}
	if node.Kind != NodeKindFeature || !canChangeStatus(node.Status, event.Status) {
		return fmt.Errorf("%w: node %q from %q to %q", ErrInvalidTransition, node.ID, node.Status, event.Status)
	}
	node.Status = event.Status
	p.state.Nodes[node.ID] = node
	return nil
}

func canChangeStatus(from, to NodeStatus) bool {
	switch from {
	case NodeStatusRunning:
		return to == NodeStatusBlocked || to == NodeStatusDone
	case NodeStatusBlocked:
		return to == NodeStatusRunning
	default:
		return false
	}
}

func (p *projection) reportCheck(event CheckReported) error {
	if _, exists := p.state.Nodes[event.NodeID]; !exists {
		return fmt.Errorf("%w: node_id %q", ErrInvalidReference, event.NodeID)
	}
	p.state.Checks = append(p.state.Checks, Check{
		NodeID: event.NodeID, Name: event.Name, Result: event.Result,
		Summary: event.Summary, SourceSeq: p.state.LastSeq + 1,
	})
	return nil
}

func (p *projection) finish(event SessionFinished) error {
	p.state.Status = event.Outcome
	p.state.Summary = event.Summary
	return nil
}
