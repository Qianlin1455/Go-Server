package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"GoServer/internal/llmclient"
	"GoServer/internal/midware"
	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/security"
	"GoServer/internal/service"
	"GoServer/internal/trace"

	"github.com/gin-gonic/gin"
	"github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
)

type evidenceHTTPFixture struct {
	tx                    *gorm.DB
	scope                 repository.TraceScope
	owner, other          string
	manager               *security.JWTManager
	graph                 *service.TraceService
	first, latest         model.ImportJob
	projectPath, nodePath string
}

// The demo supplies paths, ranges and relationship IDs. All source text is
// synthetic, including the fixture at the demo revision. No GitHub or AI calls.
const (
	evidenceHandlerPath = "internal/handler/ask_handler.go"
	evidenceServicePath = "internal/service/ask_service.go"
)

func evidenceHTTPSetup(t *testing.T) evidenceHTTPFixture {
	t.Helper()
	dsn, err := mysql.ParseDSN(os.Getenv("TEST_MYSQL_DSN"))
	if err != nil || dsn.DBName != "go_server_test" {
		t.Fatal("TEST_MYSQL_DSN must point to go_server_test")
	}
	gin.SetMode(gin.TestMode)
	db := setupMessageAPITestDB(t)
	owner := createSourceTestUser(t, db, "trace")
	other := createSourceTestUser(t, db, "other")
	project := createSourceTestProject(t, db, owner.ID, "trace")
	var demo struct {
		Reference struct {
			RevisionSHA string `json:"revision_sha"`
		} `json:"reference"`
		Events []json.RawMessage `json:"events"`
	}
	data, err := os.ReadFile("../../docs/Go-Server-v2.0-trace-demo.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &demo); err != nil {
		t.Fatal(err)
	}
	binding := model.Repository{ProjectID: project.ID, Owner: "org", Repo: "repo", DefaultBranch: "main", LastSHA: demo.Reference.RevisionSHA}
	if err := db.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	file := func(path, content string) model.SourceFile {
		return model.SourceFile{Path: path, Content: content, Language: "go", BlobSHA: strings.Repeat("b", 40)}
	}
	first := publishSourceTestFiles(t, db, project, binding.ID, binding.LastSHA, "first",
		file(evidenceHandlerPath, strings.Repeat("//\n", 85)+"OLD_HANDLER\n"),
		file(evidenceServicePath, strings.Repeat("//\n", 39)+"OLD_SERVICE\n"+strings.Repeat("//\n", 23)),
		file("other/ask_service.go", "UNRELATED_NEEDLE\n"))
	scope := repository.TraceScope{UserID: owner.ID, ProjectID: project.ID}
	if err := db.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	graph := service.NewTraceService(db)
	for i, raw := range demo.Events {
		event, err := trace.DecodeEvent(raw)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			start := event.Payload.(trace.SessionStarted)
			start.ImportJobID = &first.ID
			event.Payload = start
		}
		if _, err := graph.Record(t.Context(), scope, event); err != nil {
			t.Fatal(err)
		}
	}
	latest := publishSourceTestFiles(t, db, project, binding.ID, strings.Repeat("a", 40), "latest",
		file(evidenceHandlerPath, strings.Repeat("//\n", 85)+"NEW_HANDLER\n"),
		file(evidenceServicePath, strings.Repeat("//\n", 39)+"NEW_SERVICE\n"+strings.Repeat("//\n", 23)))
	manager, err := security.NewJWTManager(strings.Repeat("k", 32), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	token := func(userID uint64) string {
		signed, err := manager.Generate(userID)
		if err != nil {
			t.Fatal(err)
		}
		return signed
	}
	projectPath := fmt.Sprintf("/api/v1/projects/%d", project.ID)
	return evidenceHTTPFixture{
		tx: db, scope: scope, graph: graph, manager: manager,
		first: first, latest: latest, owner: token(owner.ID), other: token(other.ID),
		projectPath: projectPath, nodePath: projectPath + "/trace-sessions/" + scope.SessionID + "/nodes/",
	}
}

func (f evidenceHTTPFixture) request(t *testing.T, modelClient llmclient.Completer, token, path, body string, status int, code string) json.RawMessage {
	t.Helper()
	router := gin.New()
	private := router.Group("/api/v1", midware.JWTAuth(f.manager))
	source := service.NewSourceService(f.tx)
	ask := service.NewAskService(source, modelClient)
	NewSourceHandler(source).RegisterRoutes(private)
	NewAskHandler(ask).RegisterRoutes(private)
	NewTraceEvidenceHandler(service.NewTraceEvidenceService(f.graph, ask)).RegisterRoutes(private)
	method := http.MethodGet
	if body != "" {
		method = http.MethodPost
	}
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	out := httptest.NewRecorder()
	router.ServeHTTP(out, req)
	var reply struct {
		Code string          `json:"code"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(out.Body.Bytes(), &reply); err != nil || out.Code != status || reply.Code != code {
		t.Fatalf("%s %s: status=%d code=%q decode=%v, want %d %q", method, path, out.Code, reply.Code, err, status, code)
	}
	if status >= 400 && (reply.Data != nil || strings.Contains(out.Body.String(), "FORGED")) {
		t.Fatal("failed request disclosed a partial response")
	}
	return reply.Data
}

func TestTraceEvidenceHTTPSource(t *testing.T) {
	f := evidenceHTTPSetup(t)
	state, err := f.graph.Graph(t.Context(), f.scope)
	if err != nil || len(state.Edges) != 6 || state.Edges[5].Kind != trace.EdgeKindCalls {
		t.Fatalf("demo call edge missing: %v", err)
	}
	for _, tc := range []struct {
		node         string
		path, marker string
		first, last  uint32
	}{
		{string(state.Edges[5].LocationID), evidenceHandlerPath, "OLD_HANDLER", 86, 86},
		{"ask-api", evidenceHandlerPath, "OLD_HANDLER", 86, 86},
		{"ask-service", evidenceServicePath, "OLD_SERVICE", 40, 63},
		{"service-file", evidenceServicePath, "OLD_SERVICE", 40, 63},
	} {
		t.Run(tc.node, func(t *testing.T) {
			raw := f.request(t, nil, f.owner, f.nodePath+tc.node+"/source", "", 200, "SUCCESS")
			var location service.TraceNodeSource
			if err := json.Unmarshal(raw, &location); err != nil || location.Status != "available" ||
				location.WorkspaceStatus != "unverified" || location.FileID == 0 || location.ImportJobID != f.first.ID ||
				location.RevisionSHA != f.first.RevisionSHA || location.LineStart != tc.first ||
				location.LineEnd != tc.last || location.Path != tc.path || strings.Contains(string(raw), tc.marker) {
				t.Fatalf("wrong location %+v, err=%v", location, err)
			}
			content := f.request(t, nil, f.owner, fmt.Sprintf("%s/source-files/%d", f.projectPath, location.FileID), "", 200, "SUCCESS")
			var file struct {
				Content     string `json:"content"`
				RevisionSHA string `json:"revision_sha"`
				ImportJobID uint64 `json:"import_job_id"`
			}
			if err := json.Unmarshal(content, &file); err != nil || file.ImportJobID != f.first.ID ||
				file.RevisionSHA != f.first.RevisionSHA || !strings.Contains(file.Content, tc.marker) ||
				fmt.Sprintf("%x", sha256.Sum256([]byte(file.Content))) != location.ContentSHA256 {
				t.Fatal("source content did not match the pinned snapshot")
			}
		})
	}
	path := f.nodePath + "service-file/source"
	f.request(t, nil, f.other, path, "", 404, "NOT_FOUND")
	f.request(t, nil, "", path, "", 401, "MISSING_TOKEN")
	f.request(t, nil, f.owner, f.nodePath+"unknown/source", "", 404, "NOT_FOUND")
	f.request(t, nil, f.owner, path+"?path=go.mod", "", 400, "INVALID_ARGUMENT")
	f.request(t, nil, f.owner, path+"?import_job_id=9", "", 400, "INVALID_ARGUMENT")
}

func TestTraceEvidenceHTTPAsk(t *testing.T) {
	f := evidenceHTTPSetup(t)
	path := f.nodePath + "ask-service/ask"
	const body = `{"question":"Explain the selected source"}`
	calls := 0
	var sentID, sentContent string
	client := httpAskCompleter(func(_ context.Context, req llmclient.Request) (llmclient.Response, error) {
		calls++
		var prompt struct {
			Question string `json:"question"`
			Evidence []struct {
				ID      string `json:"evidence_id"`
				Path    string `json:"path"`
				Content string `json:"content"`
			} `json:"untrusted_evidence"`
		}
		if err := json.Unmarshal([]byte(req.UserPrompt), &prompt); err != nil || prompt.Question != "Explain the selected source" ||
			len(prompt.Evidence) != 1 || prompt.Evidence[0].Path != evidenceServicePath ||
			!strings.Contains(prompt.Evidence[0].Content, "OLD_SERVICE") || !strings.Contains(req.SystemPrompt, "untrusted_evidence") {
			t.Fatal("wrong snapshot, path, question, or prompt role")
		}
		for _, forbidden := range []string{"NEW_SERVICE", "HANDLER", "UNRELATED_NEEDLE", "运行时行为尚未测试", "本例只核对源码分支"} {
			if strings.Contains(req.UserPrompt, forbidden) {
				t.Fatalf("prompt included unrelated material %q", forbidden)
			}
		}
		sentID, sentContent = prompt.Evidence[0].ID, prompt.Evidence[0].Content
		output, err := fixtureAnswer(req.UserPrompt)
		return llmclient.Response{Content: output}, err
	})
	f.request(t, client, f.owner, f.nodePath+"ask-service/source", "", 200, "SUCCESS")
	f.request(t, client, f.other, path, body, 404, "NOT_FOUND")
	f.request(t, client, "", path, body, 401, "MISSING_TOKEN")
	f.request(t, client, f.owner, f.nodePath+"absent/ask", body, 404, "NOT_FOUND")
	f.request(t, nil, f.other, path, body, 404, "NOT_FOUND")
	f.request(t, nil, f.owner, path, body, 503, "AI_DISABLED")
	for _, invalid := range []string{
		`{"question":"q","user_id":1}`, `{"question":"q","import_job_id":2}`, `{"question":"q","revision_sha":"other"}`,
		`{"question":"q","path":"go.mod"}`, `{"question":"q","question":"other"}`, `{"question":" "}`,
		`{"question":null}`, `{"Question":"q"}`, `{"question":"q"}{}`, `{"question":"` + strings.Repeat("x", 2049) + `"}`,
	} {
		f.request(t, client, f.owner, path, invalid, 400, "INVALID_ARGUMENT")
	}
	f.request(t, client, f.owner, path, body+strings.Repeat(" ", askRequestByteLimit), 413, "REQUEST_TOO_LARGE")
	type traceAnswer struct {
		service.Answer
		ImportJobID uint64 `json:"import_job_id,string"`
		RevisionSHA string `json:"revision_sha"`
	}
	var empty traceAnswer
	raw := f.request(t, client, f.owner, f.nodePath+"root/ask", body, 200, "INSUFFICIENT_EVIDENCE")
	if err := json.Unmarshal(raw, &empty); err != nil || empty.ImportJobID != f.first.ID || empty.Citations == nil ||
		len(empty.Citations) != 0 || calls != 0 {
		t.Fatalf("abstention failed, calls=%d err=%v", calls, err)
	}
	var reply traceAnswer
	raw = f.request(t, client, f.owner, path, body, 200, "SUCCESS")
	if err := json.Unmarshal(raw, &reply); err != nil || calls != 1 || reply.Answer.Answer != "grounded answer" ||
		reply.ImportJobID != f.first.ID || reply.RevisionSHA != f.first.RevisionSHA || len(reply.Citations) != 1 {
		t.Fatalf("wrong answer or snapshot, calls=%d err=%v", calls, err)
	}
	citation := reply.Citations[0]
	if citation.EvidenceID != sentID || citation.Path != evidenceServicePath || citation.RevisionSHA != f.first.RevisionSHA ||
		citation.LineStart != 1 || citation.LineEnd != 63 || citation.ContentSHA256 != fmt.Sprintf("%x", sha256.Sum256([]byte(sentContent))) {
		t.Fatalf("citation did not match the selected span: %+v", citation)
	}
	for _, id := range []string{"forged", sentID} {
		forger := httpAskCompleter(func(_ context.Context, req llmclient.Request) (llmclient.Response, error) {
			calls++
			if strings.Contains(req.UserPrompt, sentID) {
				t.Fatal("previous request's evidence ID reused")
			}
			return llmclient.Response{Content: fmt.Sprintf(`{"answer":"FORGED","evidence_ids":[%q]}`, id)}, nil
		})
		f.request(t, forger, f.owner, path, body, 502, "MODEL_INVALID_EVIDENCE")
	}
	if calls != 3 {
		t.Fatalf("unexpected model calls %d", calls)
	}
}

func TestTraceEvidenceProjectAskRegression(t *testing.T) {
	f := evidenceHTTPSetup(t)
	path := f.projectPath + "/ai/ask"
	calls := 0
	client := httpAskCompleter(func(_ context.Context, req llmclient.Request) (llmclient.Response, error) {
		calls++
		if !strings.Contains(req.UserPrompt, "NEW_SERVICE") || strings.Contains(req.UserPrompt, "OLD_SERVICE") {
			t.Fatal("project-level request did not use its own revision")
		}
		output, err := fixtureAnswer(req.UserPrompt)
		return llmclient.Response{Content: output}, err
	})
	// The v1 route still selects by the requested revision and returns a
	// numeric job ID. A trace binding on this project must not override it.
	body := fmt.Sprintf(`{"question":"NEW_SERVICE","revision_sha":%q}`, f.latest.RevisionSHA)
	raw := f.request(t, client, f.owner, path, body, 200, "SUCCESS")
	var reply service.AnswerResponse
	if err := json.Unmarshal(raw, &reply); err != nil || reply.ImportJobID != f.latest.ID || reply.RevisionSHA != f.latest.RevisionSHA ||
		len(reply.Citations) != 1 || reply.Citations[0].Path != evidenceServicePath {
		t.Fatalf("v1 project-level response changed, err = %v", err)
	}
	f.request(t, client, f.owner, path, strings.Replace(body, "NEW_SERVICE", "MissingNeedle", 1), 200, "INSUFFICIENT_EVIDENCE")
	f.request(t, client, f.other, path, body, 404, "NOT_FOUND")
	if calls != 1 {
		t.Fatalf("v1 project-level model calls = %d", calls)
	}
}
