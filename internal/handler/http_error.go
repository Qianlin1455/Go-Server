package handler

import (
	"GoServer/internal/llmclient"
	"GoServer/internal/response"
	"GoServer/internal/service"
	"context"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
)

// modelFailure is shared by HTTP errors and terminal SSE error frames. Never
// forward provider bodies, transport errors, or the original model output.
func modelFailure(err error) (int, string, string) {
	switch {
	case errors.Is(err, llmclient.ErrDisabled):
		return http.StatusServiceUnavailable, "AI_DISABLED", "AI 问答未启用"
	case errors.Is(err, llmclient.ErrModelTimeout):
		return http.StatusGatewayTimeout, "MODEL_TIMEOUT", "模型响应超时"
	case errors.Is(err, llmclient.ErrModelUpstream):
		return http.StatusBadGateway, "MODEL_UPSTREAM_ERROR", "模型服务暂时不可用"
	case errors.Is(err, llmclient.ErrModelInvalidResponse),
		errors.Is(err, llmclient.ErrModelResponseTooLarge),
		errors.Is(err, service.ErrInvalidModelOutput):
		return http.StatusBadGateway, "MODEL_INVALID_RESPONSE", "模型响应不符合问答协议"
	case errors.Is(err, service.ErrInvalidEvidenceReference):
		return http.StatusBadGateway, "MODEL_INVALID_EVIDENCE", "模型引用的证据无法验证"
	case errors.Is(err, llmclient.ErrModelRequestTooLarge):
		return http.StatusRequestEntityTooLarge, "AI_CONTEXT_TOO_LARGE", "问答上下文超过模型请求大小限制"
	default:
		return 0, "", ""
	}
}

func WriteServiceerror(c *gin.Context, err error) {
	// Keep a committed response intact, but retain the error for server logging.
	if c.Writer.Written() {
		_ = c.Error(err)
		c.Abort()
		return
	}

	var status int
	var code, message string
	modelStatus, modelCode, modelMessage := modelFailure(err)
	deadlineExceeded := errors.Is(err, context.DeadlineExceeded)
	if c.Request != nil {
		deadlineExceeded = deadlineExceeded || errors.Is(c.Request.Context().Err(), context.DeadlineExceeded)
	}

	switch {
	case deadlineExceeded:
		response.DeadlineExceeded(c, err)
		return

	case errors.Is(err, service.ErrInvalidMessageInput),
		errors.Is(err, service.ErrInvalidSourceInput),
		errors.Is(err, service.ErrInvalidRegisterInput),
		errors.Is(err, service.ErrInvalidPagination),
		errors.Is(err, service.ErrInvalidProjectInput):
		status = http.StatusBadRequest
		code = "INVALID_ARGUMENT"
		message = "请求参数不合法"

	case errors.Is(err, service.ErrInvalidCredentials):
		status = http.StatusUnauthorized
		code = "INVALID_CREDENTIALS"
		message = "邮箱或密码错误"

	case errors.Is(err, service.ErrUserAlreadyExists):
		status = http.StatusConflict
		code = "USER_ALREADY_EXISTS"
		message = "用户已存在"

	case errors.Is(err, service.ErrConversationForbidden):
		status = http.StatusForbidden
		code = "FORBIDDEN"
		message = "无权访问该会话"

	case errors.Is(err, service.ErrConversationNotFound):
		status = http.StatusNotFound
		code = "NOT_FOUND"
		message = "会话不存在"
	case errors.Is(err, service.ErrProjectAlreadyExists):
		status = http.StatusConflict
		code = "PROJECT_ALREADY_EXISTS"
		message = "项目名称已存在"
	case errors.Is(err, service.ErrProjectNotFound):
		status = http.StatusNotFound
		code = "NOT_FOUND"
		message = "项目不存在"
	case errors.Is(err, service.ErrSourceNotFound):
		status = http.StatusNotFound
		code = "NOT_FOUND"
		message = "源码快照或文件不存在"
	case errors.Is(err, service.ErrSourceFileTooLarge):
		status = http.StatusRequestEntityTooLarge
		code = "SOURCE_FILE_TOO_LARGE"
		message = "源码文件超过响应大小限制"

	case modelStatus != 0:
		status, code, message = modelStatus, modelCode, modelMessage

	case errors.Is(err, service.ErrInvalidTaskInput),
		errors.Is(err, service.ErrTaskSourceMessageInvalid):

		status = http.StatusBadRequest
		code = "INVALID_ARGUMENT"
		message = "任务参数不合法"

	case errors.Is(err, service.ErrTaskNotFound):

		status = http.StatusNotFound
		code = "NOT_FOUND"
		message = "任务或所属项目不存在"

	case errors.Is(err, service.ErrTaskProjectArchived):

		status = http.StatusConflict
		code = "PROJECT_ARCHIVED"
		message = "项目已归档，无法修改任务"

	case errors.Is(err, service.ErrTaskVersionConflict):

		status = http.StatusConflict
		code = "VERSION_CONFLICT"
		message = "任务版本已发生变化"

	case errors.Is(err, service.ErrInvalidTaskTransition):

		status = http.StatusConflict
		code = "INVALID_STATE_TRANSITION"
		message = "不允许的任务状态转换"
	case errors.Is(err, service.ErrInvalidEvidenceType):
		status = http.StatusBadRequest
		code = "INVALID_EVIDENCE_TYPE"
		message = "证据类型不合法"

	case errors.Is(err, service.ErrInvalidEvidenceStatus),
		errors.Is(err, service.ErrInvalidEvidenceContent):
		status = http.StatusBadRequest
		code = "INVALID_EVIDENCE_CONTENT"
		message = "证据状态或内容不合法"

	case errors.Is(err, service.ErrTaskEvidenceRequired):
		status = http.StatusConflict
		code = "EVIDENCE_REQUIRED"
		message = "任务完成前必须提交至少一条有效证据"

	default:
		//保留内部错误
		_ = c.Error(err)
		status = http.StatusInternalServerError
		code = "INTERNAL_ERROR"
		message = "服务器内部错误"
	}

	c.Set("trace_code", code)
	c.AbortWithStatusJSON(status, gin.H{
		"code":    code,
		"message": message,
	})
}
