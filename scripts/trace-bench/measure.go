package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"GoServer/internal/trace"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type client struct {
	http        *http.Client
	base, token string
}

type sample struct {
	elapsed time.Duration
	size    int
	seq     int
}

func (c *client) login(ctx context.Context, email, password string) error {
	data, _ := json.Marshal(map[string]string{"email": email, "password": password})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/api/v1/auth/login", bytes.NewReader(data))
	if err != nil {
		return errors.New("invalid login URL")
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return errors.New("cannot reach local API")
	}
	defer res.Body.Close()
	var login struct {
		Data struct {
			Token string `json:"access_token"`
		} `json:"data"`
	}
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&login) != nil || login.Data.Token == "" {
		return errors.New("test login failed, check API and test DB match")
	}
	c.token = login.Data.Token
	return nil
}

func (c *client) request(ctx context.Context, id string, write bool) (sample, error) {
	method, path := http.MethodGet, id+"/graph"
	var body []byte
	if write {
		method, path = http.MethodPost, id+"/events"
		body, _ = json.Marshal(trace.Event{
			Version: trace.ProtocolVersion, OperationID: trace.OperationID(uuid.NewString()), Type: trace.EventCheckReported,
			Payload: trace.CheckReported{NodeID: trace.RootNodeID, Name: "benchmark",
				Result: trace.CheckResultNotRun, Summary: "Synthetic latency sample"},
		})
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, bytes.NewReader(body))
	if err != nil {
		return sample{}, errors.New("bad request")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.token)
	start := time.Now()
	res, err := c.http.Do(req)
	if err != nil {
		return sample{}, errors.New("HTTP transport failed")
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	value := sample{elapsed: time.Since(start), size: len(data)}
	var reply struct {
		Code string `json:"code"`
		Data struct {
			Seq       string `json:"seq"`
			Last      string `json:"last_seq"`
			Graph     string `json:"as_of_seq"`
			Status    string `json:"status"`
			Duplicate *bool  `json:"duplicate"`
		} `json:"data"`
	}
	if err != nil || res.StatusCode != 200 || json.Unmarshal(data, &reply) != nil || reply.Code != "SUCCESS" || reply.Data.Status != "running" {
		return sample{}, fmt.Errorf("%s failed (HTTP %d)", method, res.StatusCode)
	}
	seq := reply.Data.Graph
	if write {
		if reply.Data.Duplicate == nil || *reply.Data.Duplicate || reply.Data.Seq != reply.Data.Last {
			return sample{}, errors.New("bad receipt")
		}
		seq = reply.Data.Seq
	}
	value.seq, err = strconv.Atoi(seq)
	if err != nil || value.seq <= 0 {
		return sample{}, errors.New("invalid response sequence")
	}
	return value, nil
}

func (c *client) measure(ctx context.Context, db *gorm.DB, ids []string) error {
	for i, id := range ids {
		expected := 1000
		if i == lanes {
			expected = 5000
		}
		for _, write := range []bool{true, false} {
			sample, err := c.request(ctx, id, write)
			if err != nil {
				return err
			}
			if sample.seq != expected {
				return errors.New("unexpected warm-up sequence")
			}
		}
	}
	fmt.Println("warm-up: 11 writes, 11 graph reads")
	for _, stage := range []struct {
		name           string
		ids            []string
		count, initial int
		write          bool
	}{
		{"graph-1000", ids[:lanes], 10, 1000, false},
		{"append-1000", ids[:lanes], 100, 1000, true},
		{"graph-5000", ids[lanes:], 20, 5000, false},
		{"append-5000", ids[lanes:], 20, 5000, true},
	} {
		if err := c.phase(ctx, stage.name, stage.ids, stage.count, stage.initial, stage.write, false); err != nil {
			return err
		}
	}
	// Poll only during the separate contention experiment. The extra query
	// is intentionally outside both performance-budget measurements.
	watch, cancel := context.WithCancel(ctx)
	waits := make(chan int, 1)
	go func() { waits <- peakWaiters(watch, db, ids[lanes]) }()
	err := c.phase(ctx, "same-session-5020", slices.Repeat(ids[lanes:], lanes), 1, 5020, true, true)
	cancel()
	if n := <-waits; n < 0 {
		fmt.Println("lock sampling unavailable")
	} else {
		fmt.Printf("peak concurrent waiting transactions sampled: %d\n", n)
	}
	return err
}

func peakWaiters(ctx context.Context, db *gorm.DB, id string) int {
	peak := 0
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return peak
		case <-ticker.C:
			var count int
			err := db.Raw(`SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID)
    FROM performance_schema.data_lock_waits w
    JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
    WHERE l.OBJECT_SCHEMA='go_server_test' AND l.OBJECT_NAME='trace_sessions' AND l.LOCK_DATA LIKE ?`, "%"+id+"%").Row().Scan(&count)
			if err != nil {
				return -1
			}
			peak = max(peak, count)
		}
	}
}

func (c *client) phase(ctx context.Context, name string, ids []string, count, initial int, write, contended bool) error {
	all := make([]sample, len(ids)*count)
	var wg sync.WaitGroup
	failures := make(chan error, len(ids))
	start := make(chan struct{})
	for i, id := range ids {
		wg.Go(func() {
			<-start
			for j := range count {
				value, err := c.request(ctx, id, write)
				if err != nil {
					failures <- err
					return
				}
				expected := initial
				if write {
					expected += j + 1
				}
				if !contended && value.seq != expected {
					failures <- errors.New("unexpected sequence")
					return
				}
				all[i*count+j] = value
			}
		})
	}
	began := time.Now()
	close(start)
	wg.Wait()
	elapsed := time.Since(began)
	close(failures)
	if err := <-failures; err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	samples := make([]time.Duration, len(all))
	size := 0
	for i, v := range all {
		size += v.size
		samples[i] = v.elapsed
	}
	slices.Sort(samples)
	fmt.Printf("%s n=%d lanes=%d P50=%.2fms P95=%.2fms max=%.2fms meanBytes=%d elapsed=%.2fs\n",
		name, len(all), len(ids), percentileMS(samples, 50), percentileMS(samples, 95), percentileMS(samples, 100), size/len(all), elapsed.Seconds())
	return nil
}

// Nearest rank on a nonempty, ascending sample.
func percentileMS(sorted []time.Duration, p int) float64 {
	rank := (p*len(sorted) + 99) / 100
	return float64(sorted[rank-1]) / float64(time.Millisecond)
}
