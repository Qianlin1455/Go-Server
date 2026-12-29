// Package tracemcp adapts local MCP calls to the authenticated Trace HTTP API.
package tracemcp

import (
	"errors"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Only target is serializable. A queue belongs to one exact destination.
type target struct {
	URL     string `json:"api_url"`
	User    string `json:"user_id"`
	Project string `json:"project_id"`
}

type config struct {
	target
	root  string
	token string
}

func positiveID(id string) bool {
	n, err := strconv.ParseUint(id, 10, 64)
	return err == nil && n > 0 && strconv.FormatUint(n, 10) == id
}

func configuration(offline bool) (config, error) {
	c := config{
		target: target{URL: os.Getenv("TRACE_API_URL"), User: os.Getenv("TRACE_USER_ID"), Project: os.Getenv("TRACE_PROJECT_ID")},
		root:   os.Getenv("TRACE_QUEUE_DIR"),
		token:  os.Getenv("TRACE_TOKEN"),
	}
	if c.URL == "" {
		c.URL = "http://127.0.0.1:8080"
	}
	u, err := url.Parse(c.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") ||
		(u.Scheme != "https" && (u.Scheme != "http" || !net.ParseIP(u.Hostname()).IsLoopback())) {
		return config{}, errors.New("TRACE_API_URL must be an HTTPS origin or an HTTP loopback IP origin")
	}
	if port, err := strconv.ParseUint(u.Port(), 10, 16); strings.HasSuffix(u.Host, ":") || (u.Port() != "" && (err != nil || port == 0)) {
		return config{}, errors.New("invalid TRACE_API_URL port")
	}
	c.URL = u.Scheme + "://" + u.Host
	if !positiveID(c.Project) || !positiveID(c.User) {
		return config{}, errors.New("TRACE_USER_ID and TRACE_PROJECT_ID must be positive decimal IDs")
	}
	if !offline && (c.token == "" || strings.ContainsAny(c.token, " \r\n\t")) {
		return config{}, errors.New("set TRACE_TOKEN to the access token without the Bearer prefix")
	}
	if c.root == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return config{}, errors.New("set TRACE_QUEUE_DIR to a private local directory")
		}
		c.root = filepath.Join(dir, "go-server", "trace-mcp")
	}
	if !filepath.IsAbs(c.root) {
		return config{}, errors.New("TRACE_QUEUE_DIR must be absolute")
	}
	return c, nil
}
