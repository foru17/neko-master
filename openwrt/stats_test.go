package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMihomoDeltas(t *testing.T) {
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	read := func(up, down, flowDown int, id string, begun time.Time) sample {
		t.Helper()
		fixture := fmt.Sprintf(
			`{"uploadTotal":%d,"downloadTotal":%d,"memory":4,"connections":[{"id":%q,"start":%q,"download":%d,"chains":["Proxy","Video"],"rule":"DomainSuffix","rulePayload":"example.test","metadata":{"host":"","sniffHost":"EXAMPLE.TEST","destinationIP":"192.0.2.7","sourceIP":"192.0.2.10"}}]}`,
			up, down, id, begun.Format(time.RFC3339Nano), flowDown)
		data, err := decodeSample(strings.NewReader(fixture))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}

	state := stats{}
	state.record(read(100, 1000, 800, "existing", start.Add(-time.Minute)), start)
	if len(state.history) != 0 {
		t.Fatal("first sample replayed old traffic")
	}
	rate, _ := state.record(read(105, 1200, 850, "existing", start.Add(-time.Minute)), start.Add(5*time.Second))
	result := state.view(start.Add(5*time.Second), "ready", "", 5, 1, rate)
	if result.Day != (traffic{5, 200}) || result.Rate != (traffic{1, 40}) {
		t.Fatalf("incorrect delta: %+v", result)
	}
	if want := (rankEntry{"example.test", rankTally{traffic{0, 50}, 0}}); result.Ranks[0][0] != want {
		t.Fatalf("domain ranking got %#v, want %#v", result.Ranks[0], want)
	}
	if result.Ranks[3][0].Label != "Video" || result.Ranks[4][0].Label != "DomainSuffix · example.test" {
		t.Fatalf("unexpected policy/rule: %+v %+v", result.Ranks[3], result.Ranks[4])
	}

	state.record(read(2, 8, 6, "fresh", start.Add(6*time.Second)), start.Add(10*time.Second))
	result = state.view(start.Add(10*time.Second), "ready", "", 5, 1, traffic{})
	if result.Day != (traffic{7, 208}) || result.Ranks[0][0].Down != 56 {
		t.Fatalf("gateway reset counted incorrectly: %+v", result)
	}
	now := start.Add(24 * time.Hour)
	state.clearExpired(now)
	result = state.view(now, "ready", "", 5, 0, traffic{})
	if len(result.History) != 0 || len(result.Ranks[0]) != 0 {
		t.Fatal("old buckets did not expire")
	}
}

func TestCollectorUsesLocalSecretAndReturnsStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/connections" || r.Header.Get("Authorization") != "Bearer sample-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, `{"uploadTotal":3,"downloadTotal":8,"connections":null}`)
	}))
	defer server.Close()
	source := gateway{client: server.Client(), url: server.URL + "/connections", secret: "sample-secret"}
	data, err := source.collect(context.Background())
	if err != nil || data.total != (traffic{3, 8}) {
		t.Fatalf("received %#v, %v", data, err)
	}
	source.secret = ""
	if _, err := source.collect(context.Background()); err == nil || err.Error() != "http_401" {
		t.Fatalf("incorrect error: %v", err)
	}
}

func TestBoundsAndPersistence(t *testing.T) {
	var input strings.Builder
	input.WriteString(`{"uploadTotal":9,"downloadTotal":8,"connections":[`)
	for i := 0; i < maxTrackedFlows+12; i++ {
		if i != 0 {
			input.WriteByte(',')
		}
		fmt.Fprintf(&input, `{"id":"%d"}`, i)
	}
	input.WriteString("]}")
	current, err := decodeSample(strings.NewReader(input.String()))
	if err != nil || current.active != maxTrackedFlows+12 || len(current.connections) != maxTrackedFlows {
		t.Fatalf("flow cap: %d active %d tracked %v", current.active, len(current.connections), err)
	}
	if _, err := decodeSample(strings.NewReader(input.String() + " junk")); err == nil {
		t.Fatal("accepted malformed JSON")
	}

	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	state := stats{}
	at := bucketAt(now)
	for i := historyCount - 1; i >= 0; i-- {
		state.history = append(state.history, bucket{at - int64(i)*bucketSeconds, traffic{1<<62 - 1, 1<<62 - 1}, 0})
	}
	state.ranking[0].at = at
	for i := range state.ranking[0].rows {
		state.ranking[0].rows[i] = make(map[string]rankTally)
		for n := 0; n < maxRankKeys; n++ {
			key := fmt.Sprintf("%02d%s", n, strings.Repeat(`"`, 94))
			state.ranking[0].rows[i][key] = rankTally{traffic{1<<62 - 1, 1<<62 - 1}, 1}
		}
	}
	config := settings{port: 9090, history: filepath.Join(t.TempDir(), "history.json")}
	if err := writeBounded(config.history, historyFile{config.port, state.history}, maxHistoryBytes, true); err != nil {
		t.Fatal(err)
	}
	restored := stats{}
	if err := loadHistory(config, &restored, now); err != nil || len(restored.history) != historyCount {
		t.Fatalf("history restore: %d buckets, %v", len(restored.history), err)
	}
	config.port++
	restored = stats{}
	if err := loadHistory(config, &restored, now); err != nil || len(restored.history) != 0 {
		t.Fatal("history from a different gateway was restored")
	}
	dashboardPath := filepath.Join(t.TempDir(), "status.json")
	result := state.view(now, "ready", "", 5, current.active, traffic{})
	if !result.Partial || len(result.Ranks[0]) != maxRankRows {
		t.Fatal("partial status or ranking bound missing")
	}
	if err := writeBounded(dashboardPath, result, maxDashboardBytes, false); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(dashboardPath)
	if err != nil || !json.Valid(original) {
		t.Fatalf("invalid dashboard snapshot: %v", err)
	}
	if err := writeBounded(dashboardPath, result, 24, false); err == nil {
		t.Fatal("allowed an oversized snapshot")
	}
	replacement, err := os.ReadFile(dashboardPath)
	if err != nil || string(original) != string(replacement) {
		t.Fatal("failed write lost the last dashboard")
	}
}
