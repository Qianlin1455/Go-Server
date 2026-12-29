package trace

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func report(kind EventType, payload string) []byte {
	return []byte(fmt.Sprintf(`{"v":1,"operation_id":"op","type":%q,"payload":%s}`, kind, payload))
}

func requireInvalid(t *testing.T, data []byte, field string) {
	t.Helper()
	event, err := DecodeEvent(data)
	if !errors.Is(err, ErrInvalidEvent) || !strings.Contains(err.Error(), field) || event != (Event{}) {
		t.Fatalf("got %+v, %v, want empty event and error for %s", event, err, field)
	}
}

func TestOperationID(t *testing.T) {
	const payload = `{"agent":"fixture","title":"test"}`
	for _, id := range []string{"", " ", "编号", strings.Repeat("x", 65)} {
		data := strings.Replace(string(report(EventSessionStarted, payload)), `"op"`, `"`+id+`"`, 1)
		requireInvalid(t, []byte(data), "operation_id")
	}
	id := strings.Repeat("aB", 32)
	data := strings.Replace(string(report(EventSessionStarted, payload)), `"op"`, `"`+id+`"`, 1)
	got, err := DecodeEvent([]byte(data))
	if err != nil || string(got.OperationID) != id {
		t.Fatalf("64 ASCII characters must retain case: %+v, %v", got, err)
	}
}

func TestTextLimits(t *testing.T) {
	title := strings.Repeat("测", 200)
	summary := strings.Repeat("测", 682) + "ab" // 2048 bytes
	for _, tc := range []struct {
		kind                EventType
		format, text, field string
	}{
		{EventSessionStarted, `{"agent":"test","title":%q}`, title, "title"},
		{EventSessionFinished, `{"outcome":"failed","summary":%q}`, summary, "summary"},
		{EventCheckReported, `{"node_id":"a","name":"test","result":"failed","summary":%q}`, summary, "summary"},
	} {
		t.Run(string(tc.kind), func(t *testing.T) {
			if _, err := DecodeEvent(report(tc.kind, fmt.Sprintf(tc.format, tc.text))); err != nil {
				t.Fatal(err)
			}
			requireInvalid(t, report(tc.kind, fmt.Sprintf(tc.format, tc.text+"x")), tc.field)
		})
	}
}

func TestInvalidPayloadFields(t *testing.T) {
	for _, tc := range []struct {
		kind           EventType
		field, payload string
	}{
		{EventSessionStarted, "title", `{"agent":"a","title":"　"}`},
		{EventSessionStarted, "agent", `{"title":"start"}`},
		{EventSessionStarted, "task_id", `{"agent":"a","title":"start","task_id":0}`},
		{EventSessionStarted, "import_job_id", `{"agent":"a","title":"start","import_job_id":null}`},
		{EventSessionStarted, "import_job_id", `{"agent":"a","title":"start","import_job_id":0}`},
		{EventSessionStarted, "import_job_id", `{"agent":"a","title":"start","import_job_id":-1}`},
		{EventNodeAdded, "id", `{"parent_id":"root","label":"x","kind":"api"}`},
		{EventNodeAdded, "parent_id", `{"id":"a","label":"x","kind":"symbol"}`},
		{EventNodeAdded, "label", `{"id":"a","parent_id":"root","kind":"api"}`},
		{EventNodeAdded, "kind", `{"id":"a","parent_id":"root","label":"x","kind":"root"}`},
		{EventNodeAdded, "path", `{"id":"a","parent_id":"root","label":"x","kind":"feature","path":""}`},
		{EventEdgeAdded, "from", `{"to":"b","kind":"calls"}`},
		{EventEdgeAdded, "to", `{"from":"a","kind":"imports"}`},
		{EventEdgeAdded, "kind", `{"from":"a","to":"b","kind":"contains"}`},
		{EventEdgeAdded, "location_id", `{"from":"a","to":"b","kind":"calls","location_id":" "}`},
		{EventNodeStatusChanged, "id", `{"status":"running"}`},
		{EventNodeStatusChanged, "status", `{"id":"a","status":"completed"}`},
		{EventCheckReported, "node_id", `{"name":"test","result":"passed","summary":"ok"}`},
		{EventCheckReported, "name", `{"node_id":"a","result":"passed","summary":"ok"}`},
		{EventCheckReported, "result", `{"node_id":"a","name":"test","result":"done","summary":"ok"}`},
		{EventCheckReported, "summary", `{"node_id":"a","name":"test","result":"passed"}`},
		{EventSessionFinished, "outcome", `{"outcome":"running","summary":"ok"}`},
		{EventSessionFinished, "summary", `{"outcome":"cancelled","summary":"\t"}`},
	} {
		t.Run(string(tc.kind)+"/"+tc.field, func(t *testing.T) {
			requireInvalid(t, report(tc.kind, tc.payload), tc.field)
		})
	}
}

func TestValidPayloadsWithoutSession(t *testing.T) {
	for _, tc := range []struct {
		kind    EventType
		payload string
	}{
		{EventSessionStarted, `{"title":"test","agent":"fixture","task_id":18446744073709551615}`},
		{EventSessionStarted, `{"title":"test","agent":"fixture","import_job_id":18446744073709551615}`},
		{EventEdgeAdded, `{"from":"a","to":"b","kind":"imports"}`},
		{EventNodeStatusChanged, `{"id":"a","status":"blocked"}`},
		{EventNodeStatusChanged, `{"id":"a","status":"running"}`},
		{EventCheckReported, `{"node_id":"a","name":"test","result":"passed","summary":"ok"}`},
		{EventSessionFinished, `{"outcome":"cancelled","summary":"stop"}`},
	} {
		if _, err := DecodeEvent(report(tc.kind, tc.payload)); err != nil {
			t.Errorf("%s: %v", tc.kind, err)
		}
	}
}

func TestFileFields(t *testing.T) {
	const prefix = `{"id":"f","kind":"file","label":"source","parent_id":"p",`
	for _, tc := range []struct{ name, fields, invalid string }{
		{"create", `"path":"a.go","action":"create"`, ""},
		{"delete", `"path":"a.go","action":"delete"`, ""},
		{"modify", `"path":"pkg/a.go","action":"modify","line_start":1,"line_end":3`, ""},
		{"missing path", `"action":"create"`, "path"},
		{"missing action", `"path":"a.go"`, "action"},
		{"unknown action", `"path":"a.go","action":"move"`, "action"},
		{"read needs range", `"path":"a.go","action":"read"`, "line_start"},
		{"modify needs range", `"path":"a.go","action":"modify"`, "line_start"},
		{"missing end", `"path":"a.go","action":"create","line_start":1`, "line_end"},
		{"missing start", `"path":"a.go","action":"delete","line_end":1`, "line_start"},
		{"explicit zero", `"path":"a.go","action":"create","line_start":0,"line_end":0`, "line_start"},
		{"reversed", `"path":"a.go","action":"read","line_start":2,"line_end":1`, "line_end"},
		{"null range", `"path":"a.go","action":"create","line_start":null,"line_end":null`, "line_start"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := report(EventNodeAdded, prefix+tc.fields+"}")
			if tc.invalid != "" {
				requireInvalid(t, data, tc.invalid)
			} else if _, err := DecodeEvent(data); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRejectInvalidFilePaths(t *testing.T) {
	history := decodedDemo(t)[:4]
	for _, path := range []string{
		"", " ", ".", "..", "../outside", "dir/../outside", `dir\..\outside`,
		`dir/..\outside`, `dir\../outside`,
		"/etc/config", `\rooted`, `C:\source.go`, "D:relative", `\\server\share`, "x\x00y", "a\nb", "a\u007fb",
	} {
		t.Run(fmt.Sprintf("%q", path), func(t *testing.T) {
			action := FileActionCreate
			bad := testEvent("bad-path", NodeAdded{
				ID: "f", Kind: NodeKindFile, ParentID: "ask-api", Label: "source", Path: &path, Action: &action,
			})
			encoded, err := json.Marshal(bad)
			if err != nil {
				t.Fatal(err)
			}
			requireInvalid(t, encoded, "path")
			assertRejected(t, history, bad, ErrInvalidEvent)
		})
	}
}
