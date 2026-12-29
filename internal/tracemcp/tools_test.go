package tracemcp

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
)

func TestOperationIdentity(t *testing.T) {
	first := start(t)
	second := start(t)
	if first.Session == second.Session || first.ID == second.ID {
		t.Fatal("independent starts reused identity")
	}
	repeated := makeOperation(t, "trace_start", fmt.Sprintf(`{"session_id":%q,"operation_id":%q,"agent":"Codex","title":"只读调查"}`, first.Session, first.ID))
	if repeated.Session != first.Session || !bytes.Equal(first.Body, repeated.Body) {
		t.Fatal("explicit retry changed operation")
	}
	args := fmt.Sprintf(`{"session_id":%q,"node_id":"root","name":"unit","result":"not_run","summary":"pending"}`, first.Session)
	a, b := makeOperation(t, "trace_check", args), makeOperation(t, "trace_check", args)
	if a.ID == b.ID || a.Session != b.Session {
		t.Fatal("independent check report deduplicated by content")
	}
}

func TestSensitiveAndInvalidInput(t *testing.T) {
	for _, args := range []string{
		`{"title":"x","title":"y","agent":"z"}`,
		`{"title":"x","agent":"z","task_id":null}`,
		`{"title":"x","agent":"z","token":"value"}`,
		`{"title":"Bearer test-token","agent":"test"}`,
		`{"title":"test-only-\u0061ccess","agent":"test"}`,
		`{"title":"x","agent":"z","operation_id":"missing-session"}`,
		`{"title":"x","agent":"z","session_id":"12345678-1234-1234-1234-123456789abc"}`,
		`{"title":"x","agent":"z","session_id":"../unsafe","operation_id":"retry"}`,
		`{"title":"x","agent":"z","session_id":"12345678-1234-1234-1234-123456789abc","operation_id":null}`,
		`{"title":"x","agent":"` + strings.Repeat("a", 33000) + `"}`,
	} {
		if op, code := tools[0].parse([]byte(args), fakeToken); code == "" || len(op.Body) != 0 {
			t.Fatal("unsafe or invalid call accepted")
		}
	}
	op := makeOperation(t, "trace_start", `{"agent":"Codex","title":"task","task_id":18446744073709551615,"import_job_id":9007199254740993}`)
	if !bytes.Contains(op.Body, []byte("18446744073709551615")) || !bytes.Contains(op.Body, []byte("9007199254740993")) {
		t.Fatal("numeric IDs lost precision")
	}
}
