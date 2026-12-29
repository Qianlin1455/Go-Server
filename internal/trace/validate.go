package trace

import (
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Only validate facts available in a single report. Reference checks and
// legal transitions depend on the preceding events in the session.
func validOperationID(id OperationID) bool {
	if len(id) > MaxOperationIDLength || strings.TrimSpace(string(id)) == "" {
		return false
	}
	for i := range len(id) {
		if id[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func blank(s string) bool { return strings.TrimSpace(s) == "" }

func (p SessionStarted) validate() error {
	if blank(p.Title) || utf8.RuneCountInString(p.Title) > MaxTitleLength {
		return fmt.Errorf("title must contain 1 to %d characters and be nonblank", MaxTitleLength)
	}
	if blank(p.Agent) {
		return errors.New("agent is required")
	}
	if p.TaskID != nil && *p.TaskID == 0 {
		return errors.New("task_id must be positive")
	}
	if p.ImportJobID != nil && *p.ImportJobID == 0 {
		return errors.New("import_job_id must be positive")
	}
	return nil
}

func (p NodeAdded) validate() error {
	if blank(string(p.ID)) {
		return errors.New("id is required")
	}
	if blank(string(p.ParentID)) {
		return errors.New("parent_id is required")
	}
	if blank(p.Label) {
		return errors.New("label is required")
	}
	switch p.Kind {
	case NodeKindFile:
		return p.validateFile()
	case NodeKindAPI, NodeKindFeature, NodeKindSymbol:
		if p.Path != nil || p.Action != nil || p.LineStart != nil || p.LineEnd != nil {
			return errors.New("kind must be file for path, action, line_start or line_end")
		}
		return nil
	default:
		return errors.New("kind must be feature, api, symbol or file")
	}
}

func (p NodeAdded) validateFile() error {
	if p.Path == nil || !validRepoPath(*p.Path) {
		return errors.New("path must be a repository-relative file path")
	}
	if p.Action == nil {
		return errors.New("action is required")
	}
	switch *p.Action {
	case FileActionCreate, FileActionDelete:
		if p.LineStart == nil && p.LineEnd == nil {
			return nil
		}
	case FileActionRead, FileActionModify:
		// Both operations require a range.
	default:
		return errors.New("action must be read, create, modify or delete")
	}
	if p.LineStart == nil || *p.LineStart == 0 {
		return errors.New("line_start must be positive")
	}
	if p.LineEnd == nil || *p.LineEnd < *p.LineStart {
		return errors.New("line_end must be at least line_start")
	}
	return nil
}

func validRepoPath(path string) bool {
	// Check both separator styles on every host. Never clean away ".." or
	// touch the local filesystem while interpreting an Agent's report.
	name := strings.ReplaceAll(path, `\`, "/")
	return !blank(name) && name != "." && fs.ValidPath(name) &&
		!strings.Contains(name, ":") && strings.IndexFunc(name, unicode.IsControl) < 0
}

func (p EdgeAdded) validate() error {
	if blank(string(p.From)) {
		return errors.New("from is required")
	}
	if blank(string(p.To)) {
		return errors.New("to is required")
	}
	if p.Kind != EdgeKindCalls && p.Kind != EdgeKindImports {
		return errors.New("kind must be calls or imports")
	}
	if p.LocationID != nil && blank(string(*p.LocationID)) {
		return errors.New("location_id cannot be blank")
	}
	return nil
}

func (p NodeStatusChanged) validate() error {
	if blank(string(p.ID)) {
		return errors.New("id is required")
	}
	switch p.Status {
	case NodeStatusRunning, NodeStatusBlocked, NodeStatusDone:
		return nil
	default:
		return errors.New("status must be running, blocked or done")
	}
}

func (p CheckReported) validate() error {
	if blank(string(p.NodeID)) {
		return errors.New("node_id is required")
	}
	if blank(p.Name) {
		return errors.New("name is required")
	}
	switch p.Result {
	case CheckResultPassed, CheckResultFailed, CheckResultNotRun:
		return validateSummary(p.Summary)
	default:
		return errors.New("result must be passed, failed or not_run")
	}
}

func (p SessionFinished) validate() error {
	switch p.Outcome {
	case SessionStatusCompleted, SessionStatusFailed, SessionStatusCancelled:
		return validateSummary(p.Summary)
	default:
		return errors.New("outcome must be completed, failed or cancelled")
	}
}

func validateSummary(s string) error {
	if blank(s) || len(s) > MaxSummaryBytes {
		return fmt.Errorf("summary must be nonblank and at most %d bytes", MaxSummaryBytes)
	}
	return nil
}
