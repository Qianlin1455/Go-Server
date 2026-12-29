package handler

import (
	"encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"GoServer/internal/repository"
	"GoServer/internal/service"
	"GoServer/internal/trace"

	"github.com/gin-gonic/gin"
)

type TraceEvidenceHandler struct {
	svc *service.TraceEvidenceService
}

func NewTraceEvidenceHandler(svc *service.TraceEvidenceService) *TraceEvidenceHandler {
	return &TraceEvidenceHandler{svc: svc}
}

func (h *TraceEvidenceHandler) RegisterRoutes(private *gin.RouterGroup) {
	nodes := private.Group(traceBase + "/:sid/nodes/:nid")
	nodes.GET("/source", h.Source)
	nodes.POST("/ask", h.Ask)
}

func traceNodeRequest(c *gin.Context) (repository.TraceScope, trace.NodeID, bool) {
	scope, ok := traceScope(c)
	if !ok {
		return repository.TraceScope{}, "", false
	}
	node := c.Param("nid")
	if c.Request.URL.RawQuery != "" || strings.TrimSpace(node) == "" || !utf8.ValidString(node) {
		traceFailure(c, 400, "INVALID_ARGUMENT", "请指定节点，接口不接受查询参数")
		return repository.TraceScope{}, "", false
	}
	return scope, trace.NodeID(node), true
}

func (h *TraceEvidenceHandler) Source(c *gin.Context) {
	scope, node, ok := traceNodeRequest(c)
	if !ok {
		return
	}
	result, err := h.svc.Source(c.Request.Context(), scope, node)
	if err != nil {
		writeTraceEvidenceError(c, err)
		return
	}
	traceOK(c, result)
}

func (h *TraceEvidenceHandler) Ask(c *gin.Context) {
	scope, node, ok := traceNodeRequest(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	if c.ContentType() != "application/json" {
		traceFailure(c, 400, "INVALID_ARGUMENT", "需要 application/json")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, askRequestByteLimit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		switch {
		case ctx.Err() != nil:
			writeAskError(c, ctx.Err())
		case errors.As(err, &tooLarge):
			traceFailure(c, 413, "REQUEST_TOO_LARGE", "请求体超过 16 KiB")
		default:
			traceFailure(c, 400, "INVALID_ARGUMENT", "无法读取问题")
		}
		return
	}
	var request struct {
		Question string `json:"question"`
	}
	if err := json.Unmarshal(body, &request, json.RejectUnknownMembers(true)); err != nil {
		traceFailure(c, 400, "INVALID_ARGUMENT", "只接受 question 字段")
		return
	}
	result, err := h.svc.Ask(ctx, scope, node, request.Question)
	if err != nil {
		writeTraceEvidenceError(c, err)
		return
	}
	code := "SUCCESS"
	if result.InsufficientEvidence {
		code = "INSUFFICIENT_EVIDENCE"
		c.Set("trace_code", code)
	}
	// Trace APIs serialize database identifiers as decimal strings. Preserve
	// the legacy numeric import_job_id on the separate project-level route.
	data := struct {
		service.Answer
		ImportJobID uint64 `json:"import_job_id,string,omitempty"`
		RevisionSHA string `json:"revision_sha,omitempty"`
	}{result.Answer, result.ImportJobID, result.RevisionSHA}
	c.JSON(http.StatusOK, gin.H{"code": code, "data": data})
}

func writeTraceEvidenceError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, repository.ErrNotFound), errors.Is(err, repository.ErrStorage):
		traceError(c, err)
	case errors.Is(err, service.ErrInvalidSourceInput):
		traceFailure(c, 400, "INVALID_ARGUMENT", "question 不能为空或超过 2 KiB")
	default:
		writeAskError(c, err)
	}
}
