package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestWorkbench(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"index.html", "assets/test-123.js", "assets/test.js.map", ".env"} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(file), 0600); err != nil {
			t.Fatal(err)
		}
	}
	r := gin.New()
	r.GET("/healthz", func(c *gin.Context) { c.String(200, "ok") })
	if err := mountWorkbench(r.Group(""), root); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{"/app/": "index.html", "/app/assets/test-123.js": "assets/test-123.js", "/healthz": "ok", "/api/v1/nope": "", "/app/.env": "", "/app/assets/test.js.map": "", "/app/../.env": "", "/app/nested": ""} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if want == "" && w.Code != 404 || want != "" && (w.Code != 200 || w.Body.String() != want) {
			t.Errorf("%s returned %d %s", path, w.Code, w.Body.String())
		}
	}
	if err := mountWorkbench(r.Group(""), filepath.Join(root, "missing")); err == nil {
		t.Fatal("accepted explicitly missing dist")
	}
}
