package main

import (
	"testing"
	"time"
)

func TestTargets(t *testing.T) {
	const dsn = "bench@tcp(127.0.0.1:3307)/go_server_test?parseTime=true&loc=UTC"
	const address = "http://127.0.0.1:54000"
	t.Setenv("TRACE_BENCH", "")
	if validateTargets(dsn, address) == nil {
		t.Fatal("must opt in")
	}
	t.Setenv("TRACE_BENCH", "1")
	if err := validateTargets(dsn, address); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{
		"bench@tcp(127.0.0.1:3307)/go_server?parseTime=true",
		"bench@tcp(192.0.2.1:3307)/go_server_test?parseTime=true",
		"bench@tcp(127.0.0.1:3307)/go_server_test",
	} {
		if validateTargets(input, address) == nil {
			t.Fatal("unsafe test DB accepted")
		}
	}
	for _, input := range []string{"http://192.0.2.1:8888", "http://127.0.0.1:1/a", "http://user@127.0.0.1:1", "http://127.0.0.1:1?x=1", "http://localhost:1"} {
		if validateTargets(dsn, input) == nil {
			t.Fatal("unsafe API accepted")
		}
	}
}

func TestNearestRank(t *testing.T) {
	sorted := make([]time.Duration, 10)
	for i := range sorted {
		sorted[i] = time.Duration(i+1) * time.Millisecond
	}
	if percentileMS(sorted, 50) != 5 || percentileMS(sorted, 95) != 10 {
		t.Fatal("wrong percentile")
	}
}
