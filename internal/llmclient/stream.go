package llmclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"io"
	"strings"
	"time"
)

const (
	streamTimeout = 75 * time.Second
	// The wire format repeats the provider's envelope for every token. The
	// assembled protocol JSON still has the same 64 KiB cap as Complete.
	maxStreamBytes = 4 << 20
	maxEventBytes  = 512 << 10
)

// StreamingCompleter emits untrusted fragments of the model's protocol JSON.
// A non-streaming application/json response produces a final result only.
type StreamingCompleter interface {
	CompleteStream(context.Context, Request, func(string) error) (Response, error)
}

func (c *Client) CompleteStream(ctx context.Context, input Request, onContent func(string) error) (Response, error) {
	if onContent == nil {
		return Response{}, ErrInvalidConfig
	}
	return c.complete(ctx, input, onContent)
}

type streamChunk struct {
	Choices []struct {
		Index        int    `json:"index"`
		FinishReason string `json:"finish_reason"`
		Delta        struct {
			Content      string            `json:"content"`
			ToolCalls    []json.RawMessage `json:"tool_calls"`
			FunctionCall json.RawMessage   `json:"function_call"`
			Refusal      string            `json:"refusal"`
		} `json:"delta"`
	} `json:"choices"`
	Usage json.RawMessage `json:"usage"`
	Error json.RawMessage `json:"error"`
}

func readCompletionStream(ctx context.Context, body io.Reader, onContent func(string) error) (Response, error) {
	limited := &io.LimitedReader{R: body, N: maxStreamBytes + 1}
	scanner := bufio.NewScanner(limited)
	scanner.Buffer(make([]byte, 4096), maxEventBytes)
	var data []byte
	var content strings.Builder
	stopped := false
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return Response{}, err
		}
		if limited.N == 0 {
			return Response{}, ErrModelResponseTooLarge
		}
		line := scanner.Bytes()
		if len(line) != 0 {
			field, value, _ := bytes.Cut(line, []byte(":"))
			if !bytes.Equal(field, []byte("data")) {
				continue // comments, id, event, retry
			}
			value = bytes.TrimPrefix(value, []byte(" "))
			if len(data)+len(value)+1 > maxEventBytes {
				return Response{}, ErrModelResponseTooLarge
			}
			data = append(data, value...)
			data = append(data, '\n')
			continue
		}
		payload := bytes.TrimSpace(data)
		data = data[:0]
		if len(payload) == 0 {
			continue
		}
		if bytes.Equal(payload, []byte("[DONE]")) {
			if !stopped || strings.TrimSpace(content.String()) == "" {
				return Response{}, ErrModelInvalidResponse
			}
			return Response{Content: content.String()}, nil
		}
		var chunk streamChunk
		if jsonv2.Unmarshal(payload, &chunk) != nil {
			return Response{}, ErrModelInvalidResponse
		}
		if present(chunk.Error) {
			return Response{}, ErrModelUpstream
		}
		if len(chunk.Choices) == 0 && present(chunk.Usage) {
			continue
		}
		if stopped || len(chunk.Choices) != 1 {
			return Response{}, ErrModelInvalidResponse
		}
		choice := chunk.Choices[0]
		if choice.Index != 0 || len(choice.Delta.ToolCalls) != 0 || present(choice.Delta.FunctionCall) ||
			choice.Delta.Refusal != "" || (choice.FinishReason != "" && choice.FinishReason != "stop") {
			return Response{}, ErrModelInvalidResponse
		}
		stopped = choice.FinishReason == "stop"
		if part := choice.Delta.Content; part != "" {
			if len(part) > maxResponseBytes-content.Len() {
				return Response{}, ErrModelResponseTooLarge
			}
			content.WriteString(part)
			if err := onContent(part); err != nil {
				return Response{}, err
			}
		}
	}
	if err := scanner.Err(); err != nil {
		if err == bufio.ErrTooLong {
			return Response{}, ErrModelResponseTooLarge
		}
		return Response{}, classifyHTTPError(ctx, err)
	}
	if limited.N == 0 {
		return Response{}, ErrModelResponseTooLarge
	}
	return Response{}, ErrModelInvalidResponse // truncated before [DONE]
}

func present(raw json.RawMessage) bool {
	return len(raw) != 0 && !bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}
