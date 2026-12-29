package tracemcp

import (
	"strings"
	"testing"
)

func TestConfiguration(t *testing.T) {
	t.Setenv("TRACE_QUEUE_DIR", t.TempDir())
	t.Setenv("TRACE_API_URL", "")
	t.Setenv("TRACE_TOKEN", "")
	t.Setenv("TRACE_PROJECT_ID", "23")
	t.Setenv("TRACE_USER_ID", "41")
	c, err := configuration(true)
	if err != nil || c.URL != "http://127.0.0.1:8080" {
		t.Fatalf("default URL: %v", err)
	}
	if _, err := configuration(false); err == nil {
		t.Fatal("unauthenticated writer")
	}
	t.Setenv("TRACE_TOKEN", "local-fake-token")
	for _, url := range []string{"http://localhost:8000", "http://example.com", "https://user:secret@example.com", "https://example.com/?token=secret", "http://127.0.0.1/api", "https:///"} {
		t.Setenv("TRACE_API_URL", url)
		if _, err := configuration(false); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatal("unsafe URL accepted or logged")
		}
	}
	for _, url := range []string{"http://[::1]:7000", "https://example.com/"} {
		t.Setenv("TRACE_API_URL", url)
		if _, err := configuration(false); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"0", "2?", "02", "18446744073709551616"} {
		t.Setenv("TRACE_USER_ID", id)
		if _, err := configuration(false); err == nil {
			t.Fatal("bad user ID accepted")
		}
	}
}
