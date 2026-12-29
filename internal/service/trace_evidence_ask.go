package service

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"unicode/utf8"

	"GoServer/internal/repository"
	"GoServer/internal/trace"
)

func (s *TraceEvidenceService) Ask(ctx context.Context, scope repository.TraceScope, node trace.NodeID, question string) (AnswerResponse, error) {
	return s.AskStream(ctx, scope, node, question, nil)
}

// AskStream emits only provisional answer text. The final answer is trusted
// only after the normal parser and evidence validation both succeed.
func (s *TraceEvidenceService) AskStream(ctx context.Context, scope repository.TraceScope, node trace.NodeID, question string, emit func(string) error) (AnswerResponse, error) {
	if len(question) > askQuestionLimit || !utf8.ValidString(question) ||
		strings.TrimSpace(question) == "" || strings.ContainsRune(question, 0) {
		return AnswerResponse{}, ErrInvalidSourceInput
	}
	evidence, err := s.BuildNodeEvidence(ctx, scope, node)
	if parentErr := ctx.Err(); parentErr != nil {
		return AnswerResponse{}, parentErr
	}
	if err != nil {
		return AnswerResponse{}, err
	}
	// Agent labels and summaries are untrusted and unnecessary for a source
	// answer. Only pass the user's question and the selected snapshot spans.
	return s.ask.answerEvidence(ctx, question, evidence, emit)
}

// BuildNodeEvidence never does a project-wide fallback, even for an empty
// selection. Resolve the location again on POST instead of trusting a client
// to echo the file, range, or binding from a previous GET.
func (s *TraceEvidenceService) BuildNodeEvidence(ctx context.Context, scope repository.TraceScope, node trace.NodeID) (AskEvidenceResult, error) {
	ctx, cancel := context.WithTimeout(ctx, sourceSearchTimeout)
	defer cancel()
	location, err := s.locate(ctx, scope, node)
	if err != nil {
		return AskEvidenceResult{}, err
	}
	result := AskEvidenceResult{
		ImportJobID: location.ImportJobID, RevisionSHA: location.RevisionSHA,
		InsufficientEvidence: true,
	}
	if location.Status != "available" {
		return result, nil
	}
	matches, err := s.ask.source.store.TraceSourceSpans(ctx, scope, location.FileID,
		location.LineStart, location.LineEnd, askSpanByteLimit)
	if err != nil {
		return AskEvidenceResult{}, err
	}
	ranked := rankTraceSpans(matches, location.LineStart, location.LineEnd)
	result.Evidence, result.MatchesByID = buildEvidence(ranked)
	result.InsufficientEvidence = len(result.Evidence) == 0
	return result, ctx.Err()
}

// The repository has already selected intersecting spans from one file.
// Keep the best overlapping occurrence of each identical piece of source.
func rankTraceSpans(matches []repository.SourceMatch, first, last uint32) []repository.SourceMatch {
	overlap := func(m repository.SourceMatch) uint32 {
		return min(m.LineEnd, last) - max(m.LineStart, first) + 1
	}
	slices.SortFunc(matches, func(a, b repository.SourceMatch) int {
		return cmp.Or(cmp.Compare(overlap(b), overlap(a)), cmp.Compare(a.LineStart, b.LineStart), cmp.Compare(a.ID, b.ID))
	})
	seen := make(map[string]bool)
	unique := matches[:0]
	for _, m := range matches {
		if !seen[m.ContentSHA256] {
			seen[m.ContentSHA256] = true
			unique = append(unique, m)
		}
	}
	return unique
}
