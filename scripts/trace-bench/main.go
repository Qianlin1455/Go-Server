// Command trace-bench exercises the authenticated HTTP API against a local,
// explicitly selected disposable database. It never consumes MYSQL_DSN.
package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"time"

	"GoServer/internal/model"
	"GoServer/internal/security"
	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"

	driver "github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const lanes = 10

type fixture struct {
	user    model.Users
	project model.Project
	ids     []string
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func loopback(address string) bool {
	host, port, err := net.SplitHostPort(address)
	n, parseErr := strconv.ParseUint(port, 10, 16)
	return err == nil && parseErr == nil && n > 0 && net.ParseIP(host).IsLoopback()
}

func validateTargets(raw, address string) error {
	if os.Getenv("TRACE_BENCH") != "1" {
		return errors.New("set TRACE_BENCH=1 for a disposable test instance")
	}
	cfg, err := driver.ParseDSN(raw)
	if err != nil || cfg.DBName != "go_server_test" || cfg.Net != "tcp" ||
		!loopback(cfg.Addr) || !cfg.ParseTime || cfg.Loc != time.UTC {
		return errors.New("require loopback TCP TEST_MYSQL_DSN for go_server_test, parseTime=true and UTC")
	}
	endpoint, err := url.Parse(address)
	if err != nil || address != "http://"+endpoint.Host || !loopback(endpoint.Host) {
		return errors.New("require TRACE_BENCH_URL=http://<loopback IP>:<port>")
	}
	return nil
}

func run(ctx context.Context) (err error) {
	raw, address := os.Getenv("TEST_MYSQL_DSN"), os.Getenv("TRACE_BENCH_URL")
	if err := validateTargets(raw, address); err != nil {
		return err
	}
	db, err := gorm.Open(mysql.Open(raw), &gorm.Config{Logger: logger.Discard})
	if err != nil {
		return errors.New("cannot open test database")
	}
	pool, err := db.DB()
	if err != nil {
		return errors.New("cannot open connection pool")
	}
	defer pool.Close()
	var version, dbname string
	if db.Raw("SELECT VERSION(), DATABASE()").Row().Scan(&version, &dbname) != nil || dbname != "go_server_test" {
		return errors.New("unexpected database")
	}
	fmt.Printf("%s %s/%s MySQL %s\n", runtime.Version(), runtime.GOOS, runtime.GOARCH, version)
	var f fixture
	password := rand.Text()
	if err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error { return f.create(tx, password) }); err != nil {
		return errors.New("fixture transaction failed")
	}
	defer func() {
		if f.cleanup(db) != nil {
			err = errors.Join(err, fmt.Errorf("test cleanup failed for synthetic user %d project %d", f.user.ID, f.project.ID))
		} else {
			fmt.Println("cleaned up synthetic user, project, 11 sessions and events")
		}
	}()
	api := &client{base: address, http: &http.Client{
		Timeout:       16 * time.Second,
		Transport:     &http.Transport{MaxIdleConnsPerHost: lanes, DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	defer api.http.CloseIdleConnections()
	if err := api.login(ctx, f.user.Email, password); err != nil {
		return err
	}
	api.base += fmt.Sprintf("/api/v1/projects/%d/trace-sessions/", f.project.ID)
	if err := api.measure(ctx, db, f.ids); err != nil {
		return err
	}
	for i, id := range f.ids {
		want := 1100
		if i == lanes {
			want = 5030
		}
		var count, last, seq int
		row := db.Raw(`SELECT COUNT(*), MAX(e.seq), MAX(s.last_seq)
			FROM trace_events e JOIN trace_sessions s ON s.id=e.session_id
			WHERE s.id=? AND s.project_id=? AND s.user_id=?`, id, f.project.ID, f.user.ID).Row()
		if row.Scan(&count, &seq, &last) != nil || count != want || seq != want || last != want {
			return errors.New("inconsistent persisted sequence")
		}
	}
	fmt.Println("verified all 11 streams, contiguous through 1100 and 5030")
	return nil
}

// Seed one event short of the measured size. The warm-up POST for each
// stream is a real write and brings it to exactly 1,000 or 5,000 events.
func (f *fixture) create(tx *gorm.DB, password string) error {
	hash, err := security.HashPassword(password)
	if err != nil {
		return err
	}
	label := "bench-" + uuid.NewString()
	f.user = model.Users{UserName: label, Email: label + "@local.invalid", Password: hash}
	if err := tx.Create(&f.user).Error; err != nil {
		return err
	}
	f.project = model.Project{UserID: f.user.ID, Name: label, Status: model.ProjectStatusActive}
	if err := tx.Create(&f.project).Error; err != nil {
		return err
	}
	for i := 0; i <= lanes; i++ {
		n := 999
		if i == lanes {
			n = 4999
		}
		events := tracetest.History(n + 1)[:n]
		state, err := trace.Replay(events)
		if err != nil || state.LastSeq != uint64(n) || state.Status != trace.SessionStatusRunning {
			return errors.New("bad fixture")
		}
		start := events[0].Payload.(trace.SessionStarted)
		now, id := time.Now().UTC(), uuid.NewString()
		row := model.TraceSession{
			ID: id, UserID: f.user.ID, ProjectID: f.project.ID,
			Title: start.Title, Agent: start.Agent, LastSeq: state.LastSeq,
			Status: state.Status, StartedAt: now, UpdatedAt: now,
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		entries := make([]model.TraceEvent, 0, n)
		for j, event := range events {
			payload, err := json.Marshal(event.Payload)
			if err != nil {
				return err
			}
			entries = append(entries, model.TraceEvent{
				SessionID: id, Seq: uint64(j + 1), OperationID: event.OperationID,
				Version: event.Version, Type: event.Type, Payload: string(payload), CreatedAt: now,
			})
		}
		if err := tx.CreateInBatches(entries, 200).Error; err != nil {
			return err
		}
		f.ids = append(f.ids, id)
	}
	return nil
}

func (f fixture) cleanup(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("session_id IN ?", f.ids).Delete(&model.TraceEvent{}).Error; err != nil {
			return err
		}
		if err := tx.Where("id IN ? AND user_id=? AND project_id=?", f.ids, f.user.ID, f.project.ID).Delete(&model.TraceSession{}).Error; err != nil {
			return err
		}
		if err := tx.Where("id=? AND user_id=?", f.project.ID, f.user.ID).Delete(&model.Project{}).Error; err != nil {
			return err
		}
		return tx.Where("id=? AND email=?", f.user.ID, f.user.Email).Delete(&model.Users{}).Error
	})
}
