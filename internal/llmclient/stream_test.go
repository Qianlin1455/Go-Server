package llmclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCompleteStream(t *testing.T) {
	const chunks = ": keepalive\r\n\r\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\"},\"finish_reason\":null}]}\r\n\r\n" +
		"data: {\"choices\":[\r\ndata: {\"delta\":{\"content\":\"中文\"}}]}\r\n\r\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"!\"},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: {\"choices\":[],\"usage\":{}}\n\ndata: [DONE]\n\n"
	for _, tc := range []struct{ name, contentType, body, want, wantParts string }{
		{"sse", "text/event-stream; charset=utf-8", chunks, "中文!", "中文|!"},
		{"json fallback", "application/json", normalCompletion, "  raw answer\n", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var req completionRequest
				if json.NewDecoder(r.Body).Decode(&req) != nil || !req.Stream || !strings.Contains(r.Header.Get("Accept"), "text/event-stream") ||
					r.Header.Get("Authorization") != "Bearer fixture-secret" || len(req.Messages) != 2 {
					t.Error("missing stream request parameters")
				}
				w.Header().Set("Content-Type", tc.contentType)
				fmt.Fprint(w, tc.body)
			}))
			defer upstream.Close()
			var parts []string
			client := testClient(t, upstream)
			response, err := client.CompleteStream(t.Context(), Request{}, func(part string) error { parts = append(parts, part); return nil })
			if err != nil || calls.Load() != 1 || response.Content != tc.want || strings.Join(parts, "|") != tc.wantParts ||
				client.http.Timeout != 8*time.Second || streamTimeout != 75*time.Second {
				t.Fatalf("unexpected stream response: calls=%d err=%v", calls.Load(), err)
			}
		})
	}
}

func TestCompletionStreamRejected(t *testing.T) {
	const prefix = "data: {\"choices\":[{\"delta\":{\"content\":\"abc\"}}]}\n\n"
	for _, tc := range []struct {
		name, body string
		want       error
	}{
		{"truncated", prefix, ErrModelInvalidResponse},
		{"missing stop", prefix + "data: [DONE]\n\n", ErrModelInvalidResponse},
		{"length", prefix + `data: {"choices":[{"delta":{},"finish_reason":"length"}]}` + "\n\n", ErrModelInvalidResponse},
		{"refusal", `data: {"choices":[{"delta":{"refusal":"private-body"}}]}` + "\n\n", ErrModelInvalidResponse},
		{"tool", `data: {"choices":[{"delta":{"tool_calls":[{}]}}]}` + "\n\n", ErrModelInvalidResponse},
		{"function", `data: {"choices":[{"delta":{"function_call":{}}}]}` + "\n\n", ErrModelInvalidResponse},
		{"duplicate", `data: {"choices":[],"choices":[{"delta":{"content":"x"}}]}` + "\n\n", ErrModelInvalidResponse},
		{"provider", `data: {"error":{"message":"private-body"}}` + "\n\n", ErrModelUpstream},
		{"event limit", "data: " + strings.Repeat("x", maxEventBytes), ErrModelResponseTooLarge},
		{"content limit", `data: {"choices":[{"delta":{"content":"` + strings.Repeat("x", maxResponseBytes+1) + `"}}]}` + "\n\n", ErrModelResponseTooLarge},
		{"wire limit", strings.Repeat(": padding\n", maxStreamBytes/10+1), ErrModelResponseTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response, err := readCompletionStream(t.Context(), strings.NewReader(tc.body), func(string) error { return nil })
			if !errors.Is(err, tc.want) || response.Content != "" || strings.Contains(err.Error(), "private-body") {
				t.Fatalf("expected sanitized stream error %v, got %v", tc.want, err)
			}
		})
	}
}

func TestCompleteStreamCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	canceled := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-time.After(3 * time.Second):
			t.Error("provider connection not canceled")
		}
	}))
	defer upstream.Close()
	_, err := testClient(t, upstream).CompleteStream(ctx, Request{}, func(string) error { cancel(); return nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation lost: %v", err)
	}
	select {
	case <-canceled:
	case <-time.After(4 * time.Second):
		t.Fatal("provider did not observe cancellation")
	}
}
