package tracemcp

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"net/http"
	"strconv"
	"time"

	"GoServer/internal/trace"
)

type receipt struct {
	Seq       string              `json:"seq"`
	LastSeq   string              `json:"last_seq"`
	Duplicate *bool               `json:"duplicate"`
	Status    trace.SessionStatus `json:"status"`
}

func (r receipt) valid(start bool) bool {
	if !positiveID(r.Seq) || !positiveID(r.LastSeq) || r.Duplicate == nil {
		return false
	}
	seq, _ := strconv.ParseUint(r.Seq, 10, 64)
	last, _ := strconv.ParseUint(r.LastSeq, 10, 64)
	if seq > last || (seq == 1) != start {
		return false
	}
	switch r.Status {
	case trace.SessionStatusRunning, trace.SessionStatusCompleted, trace.SessionStatusFailed, trace.SessionStatusCancelled:
		return true
	}
	return false
}

type failure struct {
	code       string
	retryAfter time.Duration
	blocked    bool
}

type api struct {
	target
	token    string
	client   *http.Client
	verified bool
}

func newAPI(c config) *api {
	return &api{target: c.target, token: c.token, client: &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (a *api) send(ctx context.Context, op operation) (*receipt, failure) {
	// The credential is fixed for this process. Verify the expected account
	// before sending even the first byte of a recovered event.
	if !a.verified {
		data, fail := a.request(ctx, http.MethodGet, "/api/v1/users/me", nil)
		if fail.code != "" {
			return nil, fail
		}
		var me struct {
			ID jsontext.Value `json:"user_id"`
		}
		if json.Unmarshal(data, &me) != nil || (string(me.ID) != a.User && string(me.ID) != strconv.Quote(a.User)) {
			return nil, failure{code: "ACCOUNT_MISMATCH", blocked: true}
		}
		a.verified = true
	}
	var header struct {
		Type trace.EventType `json:"type"`
	}
	if json.Unmarshal(op.Body, &header) != nil {
		return nil, failure{code: "INVALID_RECORD", blocked: true}
	}
	start := header.Type == trace.EventSessionStarted
	method, path := http.MethodPut, "/api/v1/projects/"+a.Project+"/trace-sessions/"+op.Session
	if !start {
		method, path = http.MethodPost, path+"/events"
	}
	data, fail := a.request(ctx, method, path, op.Body)
	if fail.code != "" {
		return nil, fail
	}
	var ack receipt
	if json.Unmarshal(data, &ack) != nil || !ack.valid(start) {
		return nil, failure{code: "INVALID_RECEIPT"}
	}
	return &ack, failure{}
}

func (a *api) request(ctx context.Context, method, path string, body []byte) (jsontext.Value, failure) {
	req, err := http.NewRequestWithContext(ctx, method, a.URL+path, bytes.NewReader(body))
	if err != nil {
		return nil, failure{code: "INVALID_URL", blocked: true}
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := a.client.Do(req)
	if err != nil {
		return nil, failure{code: "NETWORK_ERROR"}
	}
	defer res.Body.Close()
	var response struct {
		Code string         `json:"code"`
		Data jsontext.Value `json:"data"`
	}
	const maxReply = 64 << 10
	b, err := io.ReadAll(io.LimitReader(res.Body, maxReply+1))
	valid := err == nil && len(b) <= maxReply && json.Unmarshal(b, &response) == nil
	switch res.StatusCode {
	case 200, 201:
		if valid && response.Code == "SUCCESS" && len(response.Data) > 0 {
			return response.Data, failure{}
		}
		return nil, failure{code: "INVALID_RECEIPT"}
	case 401:
		return nil, failure{code: "AUTH_REQUIRED", blocked: true}
	case 429:
		return nil, failure{code: "RATE_LIMITED", retryAfter: retryAfter(res.Header.Get("Retry-After"), time.Now())}
	}
	// Never forward untrusted response text or raw network errors to the Agent.
	code := "HTTP_" + strconv.Itoa(res.StatusCode)
	if valid && res.StatusCode == 409 {
		switch response.Code {
		case "OPERATION_CONFLICT", "INVALID_REFERENCE", "NODE_CONFLICT", "INVALID_TRANSITION", "SESSION_CLOSED", "PROJECT_READ_ONLY":
			code = response.Code
		}
	}
	return nil, failure{code: code, blocked: res.StatusCode < 500 && res.StatusCode != 408}
}

func retryAfter(s string, now time.Time) time.Duration {
	if secs, err := strconv.ParseUint(s, 10, 32); err == nil {
		return time.Duration(secs) * time.Second
	}
	if d, err := http.ParseTime(s); err == nil && d.After(now) {
		return d.Sub(now)
	}
	return 0
}
