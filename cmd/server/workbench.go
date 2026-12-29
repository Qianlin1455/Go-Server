package main

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"

	"github.com/gin-gonic/gin"
)

// Vite emits a flat assets directory. Hash routing leaves every deep link
// under /app/ and requires no application-wide catch-all.
var assetName = regexp.MustCompile(`^assets/[A-Za-z0-9_-]+\.(js|css|woff2|svg)$`)

func mountWorkbench(group *gin.RouterGroup, dir string) error {
	optional := dir == ""
	if optional {
		dir = filepath.Join("web", "dist")
	}
	index, err := os.Stat(filepath.Join(dir, "index.html"))
	if optional && errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !index.Mode().IsRegular() {
		return errors.New("expected a built workbench index")
	}
	serve := func(c *gin.Context) {
		name := c.Param("asset")[1:]
		if name == "" {
			name = "index.html"
		}
		if name != "index.html" && name != "trace.svg" && !assetName.MatchString(name) {
			c.Status(http.StatusNotFound)
			return
		}
		file, err := os.OpenInRoot(dir, name)
		if err != nil {
			c.Status(http.StatusNotFound)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			c.Status(http.StatusNotFound)
			return
		}
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("Referrer-Policy", "no-referrer")
		c.Header("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		if name == "index.html" {
			c.Header("Cache-Control", "no-cache")
		}
		http.ServeContent(c.Writer, c.Request, name, info.ModTime(), file)
	}
	group.GET("/app/*asset", serve)
	group.HEAD("/app/*asset", serve)
	return nil
}
