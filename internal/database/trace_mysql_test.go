package database

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
)

// Migration tests run destructive DDL. Never consume a development or shared
// test DSN, even if the caller already exported one.
func startMigrationMySQL(t *testing.T) *mysql.Config {
	t.Helper()
	if os.Getenv("TRACE_MIGRATION_TEST") != "1" {
		t.Skip("set TRACE_MIGRATION_TEST=1 to start a disposable mysqld")
	}
	for _, tool := range []string{"mysqld", "migrate"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	data := filepath.Join(dir, "data")
	initFile := filepath.Join(dir, "init.sql")
	cfg := mysql.NewConfig()
	cfg.User, cfg.Passwd = "root", rand.Text()
	cfg.Net, cfg.Timeout = "tcp", time.Second
	cfg.MultiStatements = true
	// Initialization is offline. Set a per-run password before serving queries.
	initSQL := "ALTER USER 'root'@'localhost' IDENTIFIED BY '" + cfg.Passwd + "';\n"
	if err := os.WriteFile(initFile, []byte(initSQL), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	init := exec.CommandContext(ctx, "mysqld", "--no-defaults", "--initialize-insecure", "--datadir="+data)
	init.Dir = dir
	if out, err := init.CombinedOutput(); err != nil {
		t.Fatalf("initialize mysqld: %v\n%s", err, out)
	}

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.Addr = listener.Addr().String()
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	server := exec.Command("mysqld", "--no-defaults", "--datadir="+data, "--init-file="+initFile,
		"--bind-address=127.0.0.1", fmt.Sprintf("--port=%d", port), "--mysqlx=OFF",
		"--skip-log-bin", "--secure-file-priv=NULL", "--default-time-zone=+00:00",
		"--log-error="+filepath.Join(dir, "server.log"))
	server.Dir = dir
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		_ = server.Wait()
		close(done)
	}()
	var admin *sql.DB
	t.Cleanup(func() {
		if admin != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = admin.ExecContext(ctx, "SHUTDOWN")
			admin.Close()
			select {
			case <-done:
				return
			case <-ctx.Done():
				t.Error("timeout stopping disposable mysqld")
			}
		}
		_ = server.Process.Kill()
		<-done
	})

	db, err := sql.Open("mysql", cfg.FormatDSN())
	if err != nil {
		t.Fatal(err)
	}
	var lastErr error
	for {
		select {
		case <-done:
			db.Close()
			log, _ := os.ReadFile(filepath.Join(dir, "server.log"))
			t.Fatalf("mysqld stopped during startup: %s", strings.ReplaceAll(string(log), cfg.Passwd, "***"))
		case <-ctx.Done():
			db.Close()
			t.Fatalf("mysqld startup: %v (last connection error: %v)", ctx.Err(), lastErr)
		case <-time.After(200 * time.Millisecond):
			var actual, version string
			if err := db.QueryRowContext(ctx, "SELECT @@datadir, VERSION()").Scan(&actual, &version); err != nil {
				lastErr = err
				continue
			}
			want, err1 := os.Stat(data)
			got, err2 := os.Stat(actual)
			if err1 != nil || err2 != nil || !os.SameFile(want, got) {
				db.Close()
				t.Fatal("refusing to migrate an unexpected MySQL instance")
			}
			admin = db
			t.Logf("isolated MySQL %s on %s", version, cfg.Addr)
			return cfg
		}
	}
}

type migrationDB struct {
	*sql.DB
	name string
	dsn  string
}

func newMigrationDB(t *testing.T, server *mysql.Config, name string) migrationDB {
	t.Helper()
	root, err := sql.Open("mysql", server.FormatDSN())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if _, err := root.ExecContext(t.Context(), "CREATE DATABASE "+name+" CHARACTER SET utf8mb4"); err != nil {
		t.Fatal(err)
	}
	cfg := server.Clone()
	cfg.DBName = name
	db, err := sql.Open("mysql", cfg.FormatDSN())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return migrationDB{db, name, cfg.FormatDSN()}
}

func (db migrationDB) migrate(t *testing.T, want int, args ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	flags := []string{"-path", "../../migrations", "-database", "mysql://" + db.dsn}
	if output, err := exec.CommandContext(ctx, "migrate", append(flags, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("%s migrate %v: %v\n%s", db.name, args, err, strings.ReplaceAll(string(output), db.dsn, "***"))
	}
	var version int
	var dirty bool
	if err := db.QueryRowContext(ctx, "SELECT version, dirty FROM schema_migrations").Scan(&version, &dirty); err != nil {
		t.Fatal(err)
	}
	if version != want || dirty {
		t.Fatalf("%s: version=%d dirty=%t, want clean version %d", db.name, version, dirty, want)
	}
	t.Logf("%s migrate %s: version=%d dirty=%t", db.name, strings.Join(args, " "), version, dirty)
}
