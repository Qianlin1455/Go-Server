package service

import (
	"context"
	"errors"
	"strings"

	"GoServer/internal/repository"
	"GoServer/internal/trace"
)

type TraceGraphReader interface {
	Graph(context.Context, repository.TraceScope) (trace.SessionState, error)
}

type TraceEvidenceService struct {
	graph TraceGraphReader
	ask   *AskService
}

func NewTraceEvidenceService(graph TraceGraphReader, ask *AskService) *TraceEvidenceService {
	return &TraceEvidenceService{graph: graph, ask: ask}
}

type TraceFileCandidate struct {
	NodeID    trace.NodeID `json:"node_id"`
	Path      string       `json:"path"`
	LineStart uint32       `json:"line_start,omitempty"`
	LineEnd   uint32       `json:"line_end,omitempty"`
}

type TraceNodeSource struct {
	NodeID          trace.NodeID         `json:"node_id"`
	Status          string               `json:"status"`
	WorkspaceStatus string               `json:"workspace_status"`
	ImportJobID     uint64               `json:"import_job_id,string,omitempty"`
	RevisionSHA     string               `json:"revision_sha,omitempty"`
	Candidates      []TraceFileCandidate `json:"candidates"`
	FileID          uint64               `json:"file_id,string,omitempty"`
	Path            string               `json:"path,omitempty"`
	LineStart       uint32               `json:"line_start,omitempty"`
	LineEnd         uint32               `json:"line_end,omitempty"`
	ContentSHA256   string               `json:"content_sha256,omitempty"`
}

func (s *TraceEvidenceService) Source(ctx context.Context, scope repository.TraceScope, id trace.NodeID) (TraceNodeSource, error) {
	ctx, cancel := context.WithTimeout(ctx, sourceSearchTimeout)
	defer cancel()
	return s.locate(ctx, scope, id)
}

func (s *TraceEvidenceService) locate(ctx context.Context, scope repository.TraceScope, id trace.NodeID) (TraceNodeSource, error) {
	state, err := s.graph.Graph(ctx, scope)
	if err != nil {
		return TraceNodeSource{}, err
	}
	node, ok := state.Nodes[id]
	if !ok {
		return TraceNodeSource{}, repository.ErrNotFound
	}
	// The graph determines the node and the session header determines the SHA.
	// Both associations are fixed at creation and cannot change on append.
	session, err := repository.GetTraceSession(ctx, s.ask.source.db, scope)
	if err != nil {
		return TraceNodeSource{}, err
	}
	result := TraceNodeSource{
		NodeID: id, WorkspaceStatus: "unverified", Candidates: traceFileCandidates(state, node),
	}
	if session.ImportJobID == nil && state.ImportJobID == nil {
		result.Status = "unbound"
		return result, nil
	}
	if session.ImportJobID == nil || session.RevisionSHA == nil || state.ImportJobID == nil ||
		*session.ImportJobID != *state.ImportJobID {
		return TraceNodeSource{}, repository.ErrNotFound
	}
	result.ImportJobID, result.RevisionSHA = *session.ImportJobID, *session.RevisionSHA
	switch len(result.Candidates) {
	case 0:
		result.Status = "no_location"
		return result, nil
	case 1:
		// Only an unambiguous location may lead to a source query.
	default:
		result.Status = "choose_file"
		return result, nil
	}

	candidate := result.Candidates[0]
	file, err := s.ask.source.store.TraceFileLocation(ctx, scope, candidate.Path)
	if errors.Is(err, repository.ErrNotFound) {
		result.Status = "file_missing"
		return result, nil
	}
	if err != nil {
		return TraceNodeSource{}, err
	}
	switch {
	case candidate.LineStart == 0:
		result.Status = "no_location"
	case candidate.LineEnd > file.LastLine:
		result.Status = "out_of_range"
	default:
		result.Status = "available"
		result.Path, result.FileID = candidate.Path, file.ID
		result.LineStart, result.LineEnd = candidate.LineStart, candidate.LineEnd
		result.ContentSHA256 = file.ContentSHA256
	}
	return result, nil
}

// Only the selected file or a direct file child can be a source. A call site's
// location_id names a file node, so it uses the exact same lookup as a click.
func traceFileCandidates(state trace.SessionState, node trace.Node) []TraceFileCandidate {
	files := make([]TraceFileCandidate, 0)
	add := func(n trace.Node) {
		files = append(files, TraceFileCandidate{
			NodeID: n.ID, Path: strings.ReplaceAll(n.Path, `\`, "/"),
			LineStart: n.LineStart, LineEnd: n.LineEnd,
		})
	}
	if node.Kind == trace.NodeKindFile {
		add(node)
	} else {
		for _, edge := range state.Edges {
			if edge.Kind == trace.EdgeKindContains && edge.From == node.ID && state.Nodes[edge.To].Kind == trace.NodeKindFile {
				add(state.Nodes[edge.To])
			}
		}
	}
	return files
}
