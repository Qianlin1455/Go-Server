package tracemcp

import (
	"bytes"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"GoServer/internal/trace"
)

const capacity = 10000

type record struct {
	Target    target    `json:"target"`
	Operation operation `json:"operation"`
	Attempts  uint32    `json:"attempts"`
	Code      string    `json:"code,omitempty"`
	Blocked   bool      `json:"blocked"`
	RetryAt   time.Time `json:"retry_at,omitzero"`
	name      string
}

type store struct {
	dir     string
	lock    *os.File
	pending []*record
	next    uint64
}

// Never apply a new ACL to the caller's chosen parent directory. Only the
// dedicated child contains records. Different targets have separate locks.
func openStore(c config, readOnly bool) (*store, error) {
	key := sha256.Sum256([]byte(c.URL + "\n" + c.User + "\n" + c.Project))
	s := &store{dir: filepath.Join(c.root, fmt.Sprintf("%x", key))}
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return nil, errors.New("cannot create queue directory")
	}
	info, err := os.Lstat(s.dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || secureDirectory(s.dir) != nil {
		return nil, errors.New("queue requires a private directory without symlinks")
	}
	if !readOnly {
		path := filepath.Join(s.dir, ".lock")
		if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
			return nil, errors.New("invalid queue lock")
		}
		s.lock, err = os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return nil, errors.New("cannot open queue lock")
		}
		if lockFile(s.lock) != nil {
			s.close()
			return nil, errors.New("queue is in use, stop the other trace-mcp writer or choose another TRACE_QUEUE_DIR")
		}
	}
	if err := s.load(c, readOnly); err != nil {
		s.close()
		return nil, errors.New("queue unreadable, corrupt or bound to another target; preserve it and check the configured directory")
	}
	return s, nil
}

func (s *store) close() {
	if s.lock != nil {
		_ = s.lock.Close()
	}
}

func (s *store) load(c config, readOnly bool) error {
	entries, err := os.ReadDir(s.dir) // zero-padded names sort in acceptance order
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == ".lock" {
			continue
		}
		if strings.HasPrefix(name, ".tmp-") && entry.Type().IsRegular() {
			if !readOnly {
				if err := os.Remove(filepath.Join(s.dir, name)); err != nil {
					return err
				}
			}
			continue
		}
		n, err := strconv.ParseUint(strings.TrimSuffix(name, ".json"), 10, 64)
		if err != nil || n <= s.next || name != recordName(n) || !entry.Type().IsRegular() {
			return errors.New("bad queue entry")
		}
		f, err := os.Open(filepath.Join(s.dir, name))
		if readOnly && errors.Is(err, os.ErrNotExist) {
			continue
		} // just committed
		if err != nil {
			return err
		}
		body, err := io.ReadAll(io.LimitReader(f, 64<<10))
		_ = f.Close()
		if err != nil {
			return err
		}
		r := &record{name: name}
		if json.Unmarshal(body, r, json.RejectUnknownMembers(true)) != nil || r.Target != c.target || !validSession.MatchString(r.Operation.Session) {
			return errors.New("bad record")
		}
		event, err := trace.DecodeEvent(r.Operation.Body)
		if err != nil || string(event.OperationID) != r.Operation.ID || sensitive.Match(r.Operation.Body) ||
			(c.token != "" && bytes.Contains(r.Operation.Body, []byte(c.token))) {
			return errors.New("invalid queued operation")
		}
		s.next = n
		s.pending = append(s.pending, r)
	}
	return nil
}

func recordName(n uint64) string { return fmt.Sprintf("%020d.json", n) }

// Sync the complete candidate before atomically publishing it. Temp files
// are never eligible for sending, including after a process crash.
func (s *store) save(r *record) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(s.dir, ".tmp-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return replace(f.Name(), filepath.Join(s.dir, r.name))
}
