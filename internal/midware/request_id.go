package midware

import (
	"regexp"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
)

var requestIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		//检查客户端有没有传id,没有就生成默认id
		requestId := c.Request.Header.Get("X-Request-ID")
		if !requestIDPattern.MatchString(requestId) {
			requestId = strconv.FormatInt(time.Now().UnixNano(), 10)
		}
		//把id存入context上下文
		c.Set("request_id", requestId)
		c.Header("X-Request-ID", requestId)
		//往后执行c
		c.Next()
	}
}
