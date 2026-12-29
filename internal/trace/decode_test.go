package trace

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

func demoEvents(t testing.TB) []jsontext.Value {
	t.Helper()
	data, err := os.ReadFile("../../docs/Go-Server-v2.0-trace-demo.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Events []jsontext.Value `json:"events"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Events) != 10 {
		t.Fatalf("got %d events, want 10", len(fixture.Events))
	}
	return fixture.Events
}

func TestDecodeEventDemo(t *testing.T) {
	want := []Payload{
		SessionStarted{}, NodeAdded{}, NodeAdded{}, NodeAdded{}, NodeAdded{}, NodeAdded{},
		EdgeAdded{}, CheckReported{}, NodeStatusChanged{}, SessionFinished{},
	}
	for i, raw := range demoEvents(t) {
		id := fmt.Sprintf("demo-%02d", i+1)
		t.Run(id, func(t *testing.T) {
			event, err := DecodeEvent(raw)
			if err != nil {
				t.Fatal(err)
			}
			if event.Version != 1 || string(event.OperationID) != id || event.Type != want[i].eventType() ||
				reflect.TypeOf(event.Payload) != reflect.TypeOf(want[i]) {
				t.Fatalf("unexpected event: %+v", event)
			}

			// Check that all reported fields survive, regardless of JSON key order.
			encoded, err := json.Marshal(event)
			if err != nil {
				t.Fatal(err)
			}
			got := jsontext.Value(encoded)
			if err := got.Canonicalize(); err != nil {
				t.Fatal(err)
			}
			if err := raw.Canonicalize(); err != nil {
				t.Fatal(err)
			}
			if string(got) != string(raw) {
				t.Fatalf("round trip changed report: got %s, want %s", got, raw)
			}
		})
	}
}

func TestDecodeEventStrict(t *testing.T) {
	const start = `{"v":1,"operation_id":"x","type":"session.started","payload":{"title":"调查","agent":"codex"}}`
	for _, tc := range []struct{ name, raw string }{
		{"empty", ""},
		{"array", "[" + start + "]"},
		{"null", "null"},
		{"truncated", start[:len(start)-1]},
		{"trailing object", start + " {}"},
		{"trailing scalar", start + " null"},
		{"trailing garbage", start + "!"},
		{"unknown version", strings.Replace(start, `"v":1`, `"v":2`, 1)},
		{"quoted version", strings.Replace(start, `"v":1`, `"v":"1"`, 1)},
		{"unknown type", strings.Replace(start, "session.started", "task.start", 1)},
		{"wrong case", strings.Replace(start, "title", "Title", 1)},
		{"injected identity", strings.Replace(start, `"v"`, `"user_id":1,"v"`, 1)},
		{"server sequence", strings.Replace(start, `"v"`, `"seq":1,"v"`, 1)},
		{"duplicate key", strings.Replace(start, `"v"`, `"v":1,"v"`, 1)},
		{"escaped duplicate", strings.Replace(start, `"agent"`, `"ag\u0065nt":"x","agent"`, 1)},
		{"unknown payload field", strings.Replace(start, `"agent"`, `"result":"passed","agent"`, 1)},
		{"invalid UTF-8", strings.Replace(start, "调查", "\xff", 1)},
		{"unpaired surrogate", strings.Replace(start, "调查", `\ud800`, 1)},
		{"missing payload", `{"v":1,"operation_id":"x","type":"session.started"}`},
		{"null payload", `{"v":1,"operation_id":"x","type":"session.started","payload":null}`},
		{"array payload", `{"v":1,"operation_id":"x","type":"session.started","payload":[]}`},
		{"null optional", strings.Replace(start, `"agent"`, `"task_id":null,"agent"`, 1)},
		{"client-supplied revision", strings.Replace(start, `"agent"`, `"revision_sha":"abc","agent"`, 1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event, err := DecodeEvent([]byte(tc.raw))
			if !errors.Is(err, ErrInvalidEvent) || event != (Event{}) {
				t.Fatalf("got %+v, %v, want empty event and ErrInvalidEvent", event, err)
			}
		})
	}
}

func TestDecodeEventSize(t *testing.T) {
	const start = `{"payload":{"agent":"fixture","title":"test"},"operation_id":"a","v":1,"type":"session.started"}`
	data := []byte(start + strings.Repeat(" ", 32*1024-len(start)))
	if _, err := DecodeEvent(data); err != nil {
		t.Fatalf("rejected 32 KiB event: %v", err)
	}
	if _, err := DecodeEvent(append(data, '\n')); !errors.Is(err, ErrEventTooLarge) {
		t.Fatalf("expected size error, got %v", err)
	}
}

func FuzzDecodeEvent(f *testing.F) {
	for _, raw := range demoEvents(f) {
		f.Add([]byte(raw))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		event, err := DecodeEvent(data)
		if err != nil {
			if event != (Event{}) || (!errors.Is(err, ErrInvalidEvent) && !errors.Is(err, ErrEventTooLarge)) {
				t.Fatalf("unexpected rejection: %+v, %v", event, err)
			}
			return
		}
		encoded, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		got, err := DecodeEvent(encoded)
		if err != nil || !reflect.DeepEqual(got, event) {
			t.Fatalf("round trip changed decoded event: %+v -> %+v, %v", event, got, err)
		}
	})
}
