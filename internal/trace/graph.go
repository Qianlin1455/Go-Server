package trace

import "fmt"

func (p *projection) addNode(event NodeAdded) error {
	s := &p.state
	if _, exists := s.Nodes[event.ID]; exists {
		return fmt.Errorf("%w: %q", ErrNodeConflict, event.ID)
	}
	if _, exists := s.Nodes[event.ParentID]; !exists {
		return fmt.Errorf("%w: parent_id %q", ErrInvalidReference, event.ParentID)
	}

	// Each new ID attaches to an older node. Parents cannot be reassigned,
	// so contains edges cannot form cycles.
	node := Node{
		ID: event.ID, ParentID: event.ParentID, Kind: event.Kind,
		Label: event.Label, CreatedSeq: s.LastSeq + 1,
	}
	switch event.Kind {
	case NodeKindFeature:
		node.Status = NodeStatusRunning
	case NodeKindFile:
		node.Path, node.Action = *event.Path, *event.Action
		if event.LineStart != nil {
			node.LineStart, node.LineEnd = *event.LineStart, *event.LineEnd
		}
	}
	s.Nodes[node.ID] = node
	s.Edges = append(s.Edges, Edge{
		From: node.ParentID, To: node.ID, Kind: EdgeKindContains, SourceSeq: node.CreatedSeq,
	})
	return nil
}

// SourceSeq belongs to the first report and is not part of edge identity.
type edgeKey struct {
	from, to NodeID
	kind     EdgeKind
	location NodeID
}

func (e Edge) key() edgeKey {
	return edgeKey{e.From, e.To, e.Kind, e.LocationID}
}

func (p *projection) addEdge(event EdgeAdded) error {
	s := &p.state
	if _, exists := s.Nodes[event.From]; !exists {
		return fmt.Errorf("%w: from %q", ErrInvalidReference, event.From)
	}
	if _, exists := s.Nodes[event.To]; !exists {
		return fmt.Errorf("%w: to %q", ErrInvalidReference, event.To)
	}
	edge := Edge{From: event.From, To: event.To, Kind: event.Kind, SourceSeq: s.LastSeq + 1}
	if event.LocationID != nil {
		edge.LocationID = *event.LocationID
		if s.Nodes[edge.LocationID].Kind != NodeKindFile {
			return fmt.Errorf("%w: location_id %q must reference a file", ErrInvalidReference, edge.LocationID)
		}
	}

	// Apply may start from an existing snapshot. Replay builds the index once
	// and keeps the ordered slice as the public representation.
	if p.seenEdges == nil {
		p.seenEdges = make(map[edgeKey]struct{})
		for _, existing := range s.Edges {
			if existing.Kind != EdgeKindContains {
				p.seenEdges[existing.key()] = struct{}{}
			}
		}
	}
	if _, exists := p.seenEdges[edge.key()]; !exists {
		p.seenEdges[edge.key()] = struct{}{}
		s.Edges = append(s.Edges, edge)
	}
	return nil
}
