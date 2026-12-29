//go:build unix

package tracemcp

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func secureDirectory(dir string) error { return os.Chmod(dir, 0700) }
func lockFile(f *os.File) error        { return unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) }

func replace(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(to))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
