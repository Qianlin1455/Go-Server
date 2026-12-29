package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/security"
	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
	"github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
)

// Exercise the production route registration, including its JWT boundary.
// The matching POSTs only check coexistence and never contact GitHub or Kafka.
func catalogRouter(t *testing.T, svc *service.SourceService) (*gin.Engine, func(uint64) string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	manager, err := security.NewJWTManager(strings.Repeat("k", 32), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	private := router.Group("/api/v1", midware.JWTAuth(manager))
	private.POST("/projects/:id/repositories", func(*gin.Context) {})
	private.POST("/projects/:id/imports", func(*gin.Context) {})
	NewSourceHandler(svc).RegisterRoutes(private)
	return router, func(userID uint64) string {
		token, err := manager.Generate(userID)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
}

func catalogGet(t *testing.T, router *gin.Engine, path, token string, status int, code string) gin.H {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/projects/"+path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	out := httptest.NewRecorder()
	router.ServeHTTP(out, req)
	var response struct {
		Code string
		Data gin.H
	}
	if err := json.Unmarshal(out.Body.Bytes(), &response); err != nil || out.Code != status || response.Code != code {
		t.Fatalf("%s returned HTTP %d %q, want %d %q, parse error %v", path, out.Code, response.Code, status, code, err)
	}
	if status != 200 && response.Data != nil {
		t.Fatal("error leaked project data")
	}
	if status == 200 && out.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal("missing private response policy")
	}
	return response.Data
}

func TestSourceCatalogInput(t *testing.T) {
	// Validation and auth must finish before the first database query.
	router, token := catalogRouter(t, service.NewSourceService(nil))
	owner := token(1)
	for _, name := range []string{"repositories", "imports"} {
		path := "1/" + name
		catalogGet(t, router, path, "", 401, "MISSING_TOKEN")
		catalogGet(t, router, path, "invalid", 401, "INVALID_TOKEN")
		catalogGet(t, router, "0/"+name, owner, 400, "INVALID_ARGUMENT")
		for _, query := range []string{
			"page=0", "page=-1", "page=1.0", "page=1001", "page=1&page=2",
			"page_size=", "page_size=0", "page_size=101", "page_size=18446744073709551616",
			"user_id=2", "status=", "status=pending", "repository_id=0", "repository_id=-1",
		} {
			catalogGet(t, router, path+"?"+query, owner, 400, "INVALID_ARGUMENT")
		}
	}
	catalogGet(t, router, "1/repositories?status=succeeded", owner, 400, "INVALID_ARGUMENT")
	catalogGet(t, router, "1/repositories?repository_id=2", owner, 400, "INVALID_ARGUMENT")
	input, err := parseCatalogQuery("page=1000&page_size=100&repository_id=17&status=succeeded")
	if err != nil || input != (service.CatalogQuery{Page: 1000, PageSize: 100, RepositoryID: 17, Status: "succeeded"}) {
		t.Fatalf("incorrect filters %+v, err %v", input, err)
	}
}

func TestSourceCatalogHTTP(t *testing.T) {
	dsn, err := mysql.ParseDSN(os.Getenv("TEST_MYSQL_DSN"))
	if err != nil || dsn.DBName != "go_server_test" {
		t.Fatal("TEST_MYSQL_DSN must point to go_server_test")
	}
	db := setupMessageAPITestDB(t)
	router, token := catalogRouter(t, service.NewSourceService(db))
	user := createSourceTestUser(t, db, "owner")
	other := createSourceTestUser(t, db, "other")
	ownerToken, otherToken := token(user.ID), token(other.ID)
	project := createSourceTestProject(t, db, user.ID, "main")
	empty := createSourceTestProject(t, db, user.ID, "empty")
	foreign := createSourceTestProject(t, db, other.ID, "foreign")
	bind := func(projectID uint64, name string) model.Repository {
		t.Helper()
		r := model.Repository{ProjectID: projectID, Owner: "org", Repo: name, DefaultBranch: "main", LastSHA: strings.Repeat("a", 40)}
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
		return r
	}
	first, second := bind(project.ID, "one"), bind(project.ID, "two")
	hidden := bind(foreign.ID, "private")
	revision := strings.Repeat("b", 40)
	job := publishSourceTestFiles(t, db, project, first.ID, revision, "catalog-done",
		model.SourceFile{Path: "snapshot.go", Language: "go", Content: "package demo", BlobSHA: strings.Repeat("c", 40)})
	store := repository.NewImportJobStore(db)
	queue := func(repoID uint64, key string) uint64 {
		t.Helper()
		private := "sensitive diagnostic"
		item := model.ImportJob{
			UserID: user.ID, ProjectID: project.ID, RepositoryID: repoID, RevisionSHA: first.LastSHA,
			Status: model.ImportJobQueued, Endpoint: service.ImportCreateEndpoint, IdempotencyKey: key,
			RequestFingerprint: strings.Repeat("d", 64), LastErrorMessage: &private,
		}
		if err := store.Create(t.Context(), &item); err != nil {
			t.Fatal(err)
		}
		return item.ID
	}
	running := queue(second.ID, "catalog-running")
	if _, ok, err := store.ClaimQueuedJob(t.Context(), running, "private-worker", time.Minute); err != nil || !ok {
		t.Fatalf("claim failed: %v", err)
	}
	queued := queue(first.ID, "catalog-queued")
	// Migration 13 enforces the repository/project pair. Also exercise the
	// query against a real, valid import under a different account.
	if err := db.Model(&model.ImportJob{}).Where("id = ?", queued).Update("repository_id", hidden.ID).Error; !errors.Is(err, gorm.ErrForeignKeyViolated) {
		t.Fatalf("expected a cross-project foreign key violation, got %v", err)
	}
	publishSourceTestFiles(t, db, foreign, hidden.ID, revision, "catalog-private",
		model.SourceFile{Path: "private.go", Language: "go", Content: "package hidden", BlobSHA: strings.Repeat("d", 40)})
	base := fmt.Sprintf("%d/", project.ID)
	for _, name := range []string{"repositories", "imports"} {
		catalogGet(t, router, base+name, otherToken, 404, "PROJECT_NOT_FOUND")
		catalogGet(t, router, "18446744073709551615/"+name, ownerToken, 404, "PROJECT_NOT_FOUND")
		data := catalogGet(t, router, fmt.Sprintf("%d/%s", empty.ID, name), ownerToken, 200, "SUCCESS")
		sourceItems(t, data, 0)
		if data["total"] != float64(0) {
			t.Fatal("unrelated project leaked into counts")
		}
	}
	get := func(path string) gin.H {
		return catalogGet(t, router, base+path, ownerToken, 200, "SUCCESS")
	}
	repos := get("repositories")
	bindings := sourceItems(t, repos, 2)
	if repos["total"] != float64(2) || repos["page"] != float64(1) || repos["page_size"] != float64(20) ||
		bindings[0]["id"] != float64(second.ID) || bindings[1]["id"] != float64(first.ID) ||
		len(bindings[1]) != 8 || bindings[1]["last_sha"] != first.LastSHA || bindings[1]["default_branch"] != "main" {
		t.Fatal("repository order, fields or pagination changed")
	}
	if item := sourceItems(t, get("repositories?page=2&page_size=1"), 1)[0]; item["repo"] != first.Repo {
		t.Fatal("repository page 2 returned a different binding")
	}
	page := get("imports?page=2&page_size=1")
	if item := sourceItems(t, page, 1)[0]; page["total"] != float64(3) || item["id"] != float64(running) ||
		item["status"] != "running" || item["attempts"] != float64(1) || item["repo"] != second.Repo {
		t.Fatal("job status, order or filtered count mismatch")
	}
	all := sourceItems(t, get("imports"), 3)
	if all[0]["id"] != float64(queued) || all[2]["id"] != float64(job.ID) {
		t.Fatal("jobs must be sorted by descending ID")
	}
	for _, item := range all {
		keys := []string{"id", "project_id", "repository_id", "owner", "repo", "revision_sha", "status", "attempts", "created_at", "updated_at"}
		if len(item) != len(keys) {
			t.Fatal("unexpected import fields")
		}
		for _, key := range keys {
			if item[key] == nil {
				t.Fatalf("missing field %s", key)
			}
		}
	}
	filtered := get(fmt.Sprintf("imports?repository_id=%d&status=succeeded", first.ID))
	snapshot := sourceItems(t, filtered, 1)[0]
	if filtered["total"] != float64(1) || snapshot["id"] != float64(job.ID) || snapshot["revision_sha"] != revision ||
		snapshot["repository_id"] != float64(first.ID) || snapshot["status"] != "succeeded" {
		t.Fatal("expected the published snapshot, not the latest binding SHA")
	}
	files := get(fmt.Sprintf("source-files?revision_sha=%s&import_job_id=%.0f", snapshot["revision_sha"], snapshot["id"]))
	if sourceItems(t, files, 1)[0]["path"] != "snapshot.go" {
		t.Fatal("listed snapshot could not be opened")
	}
	sourceItems(t, get(fmt.Sprintf("imports?repository_id=%d", first.ID)), 2)
	sourceItems(t, get(fmt.Sprintf("imports?repository_id=%d", hidden.ID)), 0)
	sourceItems(t, get("imports?status=failed"), 0)
	sourceItems(t, get("imports?page=1000&page_size=100"), 0)
}
