package service

import (
	"context"
	"errors"
	"strings"
	"testing"

	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/trace"
)

type evidenceTestGraph struct{ trace.SessionState }

func (g evidenceTestGraph) Graph(context.Context, repository.TraceScope) (trace.SessionState, error) {
	// Deliberately ignores scope. The session header and both source queries
	// must still prevent a cross-user or cross-project read.
	return g.SessionState, nil
}

func TestTraceEvidenceLocation(t *testing.T) {
	ctx := t.Context()
	tx, input, binding := newAskEvidenceFixture(t)
	first := strings.Repeat("a\r\n", 256)
	second := strings.Repeat("b\n", 256)
	job := createAskTestJob(t, tx, input, binding.ID, "lines", []model.SourceFile{
		askTestFile("pkg/read.go", first+second+"tail\n"),
		askTestFile("other/read.go", "unrelated"),
		askTestFile("empty.go", ""),
	})
	scope := repository.TraceScope{UserID: input.UserID, ProjectID: input.ProjectID}
	create := func(jobID *uint64) repository.TraceScope {
		t.Helper()
		current := scope
		if err := tx.Raw("SELECT UUID()").Row().Scan(&current.SessionID); err != nil {
			t.Fatal(err)
		}
		start := trace.SessionStarted{Title: "test", Agent: "fixture", ImportJobID: jobID}
		if err := repository.CreateTraceSession(ctx, tx, current, start); err != nil {
			t.Fatal(err)
		}
		return current
	}
	scope = create(&job.ID)
	unbound := create(nil)
	state := trace.SessionState{
		ImportJobID: &job.ID,
		Nodes: map[trace.NodeID]trace.Node{
			"api":     {ID: "api", Kind: trace.NodeKindAPI},
			"symbol":  {ID: "symbol", Kind: trace.NodeKindSymbol},
			"file":    {ID: "file", Kind: trace.NodeKindFile, Path: `pkg\read.go`, LineStart: 256, LineEnd: 260},
			"other":   {ID: "other", Kind: trace.NodeKindFile, Path: "other/read.go", LineStart: 1, LineEnd: 1},
			"missing": {ID: "missing", Kind: trace.NodeKindFile, Path: "absent/read.go", Action: trace.FileActionCreate},
			"case":    {ID: "case", Kind: trace.NodeKindFile, Path: "PKG/read.go", LineStart: 1, LineEnd: 1},
			"past":    {ID: "past", Kind: trace.NodeKindFile, Path: "pkg/read.go", LineStart: 513, LineEnd: 514},
			"empty":   {ID: "empty", Kind: trace.NodeKindFile, Path: "empty.go", LineStart: 1, LineEnd: 1},
			"delete":  {ID: "delete", Kind: trace.NodeKindFile, Path: "pkg/read.go", Action: trace.FileActionDelete},
		},
		Edges: []trace.Edge{
			{Kind: trace.EdgeKindContains, From: "api", To: "file"},
			{Kind: trace.EdgeKindContains, From: "symbol", To: "other"},
			{Kind: trace.EdgeKindCalls, From: "api", To: "symbol", LocationID: "file"},
		},
	}
	source := NewSourceService(tx)
	svc := NewTraceEvidenceService(evidenceTestGraph{state}, NewAskService(source, nil))
	got, err := svc.Source(ctx, scope, "api")
	if err != nil || got.Status != "available" || got.WorkspaceStatus != "unverified" ||
		got.ImportJobID != job.ID || got.RevisionSHA != job.RevisionSHA || got.FileID == 0 ||
		got.Path != "pkg/read.go" || got.LineStart != 256 || got.LineEnd != 260 || len(got.ContentSHA256) != 64 {
		t.Fatalf("API location = %+v, err = %v", got, err)
	}
	call, err := svc.Source(ctx, scope, state.Edges[2].LocationID)
	if err != nil || call.FileID != got.FileID {
		t.Fatalf("call site = %+v, err = %v", call, err)
	}
	other, err := svc.Source(ctx, scope, "symbol")
	if err != nil || other.FileID == got.FileID || other.Path != "other/read.go" {
		t.Fatalf("symbol = %+v, err = %v", other, err)
	}
	matches, err := source.store.TraceSourceSpans(ctx, scope, got.FileID, got.LineStart, got.LineEnd, askSpanByteLimit)
	if err != nil || len(matches) != 2 {
		t.Fatalf("expected only two intersecting spans, count = %d, err = %v", len(matches), err)
	}
	for _, m := range matches {
		if m.ImportJobID != job.ID || m.SourceFileID != got.FileID || (m.Content != first && m.Content != second) {
			t.Fatal("unrelated source returned")
		}
	}
	evidence, err := svc.BuildNodeEvidence(ctx, scope, "api")
	if err != nil || evidence.InsufficientEvidence || len(evidence.Evidence) != 2 ||
		evidence.Evidence[0].Content != second || evidence.Evidence[1].Content != first {
		t.Fatalf("expected 4 overlapping lines before 1, err = %v", err)
	}

	for node, want := range map[trace.NodeID]string{
		"case": "file_missing", "missing": "file_missing", "past": "out_of_range",
		"empty": "out_of_range", "delete": "no_location",
	} {
		got, err := svc.Source(ctx, scope, node)
		if err != nil || got.Status != want || got.WorkspaceStatus != "unverified" ||
			got.FileID != 0 || got.ContentSHA256 != "" || got.LineStart != 0 || got.LineEnd != 0 {
			t.Errorf("%s = %+v, err = %v", node, got, err)
		}
		if ev, err := svc.BuildNodeEvidence(ctx, scope, node); err != nil || !ev.InsufficientEvidence || len(ev.MatchesByID) != 0 {
			t.Errorf("%s fabricated evidence, err = %v", node, err)
		}
	}
	if _, err := svc.Source(ctx, scope, "unknown"); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("missing node: %v", err)
	}
	wrongUser, wrongProject := scope, scope
	wrongUser.UserID++
	wrongProject.ProjectID++
	for _, denied := range []repository.TraceScope{wrongUser, wrongProject, unbound} {
		if _, err := svc.Source(ctx, denied, "api"); !errors.Is(err, repository.ErrNotFound) {
			t.Errorf("scope or binding mismatch: %v", err)
		}
		if _, err := source.store.TraceFileLocation(ctx, denied, got.Path); !errors.Is(err, repository.ErrNotFound) {
			t.Errorf("metadata outside session: %v", err)
		}
		if rows, err := source.store.TraceSourceSpans(ctx, denied, got.FileID, 1, 513, askSpanByteLimit); err != nil || len(rows) > 0 {
			t.Errorf("spans outside session: %d, %v", len(rows), err)
		}
	}
	state.Edges = append(state.Edges, trace.Edge{Kind: trace.EdgeKindContains, From: "api", To: "missing"})
	svc.graph = evidenceTestGraph{state}
	choice, err := svc.Source(ctx, scope, "api")
	if err != nil || choice.Status != "choose_file" || choice.FileID != 0 || len(choice.Candidates) != 2 ||
		choice.Candidates[0].NodeID != "file" || choice.Candidates[1].NodeID != "missing" {
		t.Fatalf("ambiguous API = %+v, %v", choice, err)
	}
	if ev, err := svc.BuildNodeEvidence(ctx, scope, "api"); err != nil || !ev.InsufficientEvidence {
		t.Errorf("ambiguous candidate selected automatically, err = %v", err)
	}
	state.ImportJobID = nil
	svc.graph = evidenceTestGraph{state}
	none, err := svc.Source(ctx, unbound, "file")
	if err != nil || none.Status != "unbound" || none.ImportJobID != 0 || none.RevisionSHA != "" || none.FileID != 0 {
		t.Fatalf("unbound session = %+v, %v", none, err)
	}
	if ev, err := svc.BuildNodeEvidence(ctx, unbound, "file"); err != nil || !ev.InsufficientEvidence || ev.ImportJobID != 0 {
		t.Errorf("unbound session selected an import, err = %v", err)
	}
}

func TestTraceEvidenceBudget(t *testing.T) {
	// Each full span has 256 lines. Three copies of A compete with four
	// distinct spans, plus an oversized span which must never enter the prompt.
	full := func(ch string) string { return strings.Repeat(strings.Repeat(ch, 15)+"\n", 256) }
	content := full("A") + full("B") + full("A") + full("C") + full("D") + full("E") +
		strings.Repeat("over-limit-line!\n", 256) + full("A")
	tx, input, binding := newAskEvidenceFixture(t)
	job := createAskTestJob(t, tx, input, binding.ID, "budget", []model.SourceFile{
		askTestFile("budget.go", content),
	})
	scope := repository.TraceScope{UserID: input.UserID, ProjectID: input.ProjectID}
	if err := tx.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	start := trace.SessionStarted{Title: "test", Agent: "fixture", ImportJobID: &job.ID}
	if err := repository.CreateTraceSession(t.Context(), tx, scope, start); err != nil {
		t.Fatal(err)
	}
	state := trace.SessionState{ImportJobID: &job.ID, Nodes: map[trace.NodeID]trace.Node{
		"target": {ID: "target", Kind: trace.NodeKindFile, Path: "budget.go", LineStart: 250, LineEnd: 1800},
		"large":  {ID: "large", Kind: trace.NodeKindFile, Path: "budget.go", LineStart: 1537, LineEnd: 1792},
	}}
	svc := NewTraceEvidenceService(evidenceTestGraph{state}, NewAskService(NewSourceService(tx), nil))
	ev, err := svc.BuildNodeEvidence(t.Context(), scope, "target")
	if err != nil || ev.InsufficientEvidence || len(ev.Evidence) != 4 || len(ev.MatchesByID) != 4 {
		t.Fatalf("count = %d, err = %v", len(ev.Evidence), err)
	}
	total := 0
	for i, expected := range []string{"B", "A", "C", "D"} {
		got := ev.Evidence[i]
		total += len(got.Content)
		if got.Content != full(expected) || got.LineStart != uint32((i+1)*256+1) || got.SourceSpanID != ev.MatchesByID[got.ID].ID {
			t.Errorf("wrong span %d, got line %d", i, got.LineStart)
		}
		t.Logf("span %d %s:%d-%d (%d bytes)", got.SourceSpanID, got.Path, got.LineStart, got.LineEnd, len(got.Content))
	}
	if total != 16<<10 {
		t.Errorf("unexpected source size %d", total)
	}
	empty, err := svc.BuildNodeEvidence(t.Context(), scope, "large")
	if err != nil || !empty.InsufficientEvidence || len(empty.Evidence) != 0 {
		t.Fatalf("oversized span should not be truncated, err = %v", err)
	}
}
