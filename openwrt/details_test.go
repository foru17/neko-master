package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestDetailsCorrelateSamplesAndPersist(t *testing.T) {
	now := time.Unix(1800000000, 0)
	flow := connection{ID: "a", Start: now.Add(time.Second).Format(time.RFC3339), Rule: "RuleSet",
		RulePayload: "test", Chains: []string{"Japan", "Auto", "Proxy"}}
	flow.Metadata.Host = "example.test"
	flow.Metadata.DestinationIP = "203.0.113.11"
	flow.Metadata.SourceIP = "192.168.1.2"
	state := stats{details: &detailStore{}}
	state.record(sample{}, now)
	flow.Download = 20
	state.record(sample{total: traffic{Down: 20}, connections: []connection{flow}}, now.Add(2*time.Second))
	flow.Download = 60
	state.record(sample{total: traffic{Down: 60}, connections: []connection{flow}}, now.Add(5*time.Minute))
	state.details.recordHealth(now, 17*time.Millisecond, "")
	state.details.recordHealth(now.Add(time.Minute), 0, "controller_unavailable")

	file := filepath.Join(t.TempDir(), "details.json.gz")
	if err := state.details.save(file, 9090); err != nil {
		t.Fatal(err)
	}
	var restored detailStore
	if err := restored.load(file, 9090, now.Add(5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	recent := restored.query(now.Unix()+300, now.Unix()+599).Rows
	if len(recent) != 1 || recent[0].Down != 40 || recent[0].Connections != 0 {
		t.Fatalf("unexpected interval: %+v", recent)
	}
	all := restored.query(now.Unix(), now.Unix()+599).Rows
	if len(all) != 1 || all[0].Domain != "example.test" || all[0].IP != "203.0.113.11" ||
		all[0].Device != "192.168.1.2" || all[0].Rule != "Proxy" || all[0].Path != "Japan\x1fAuto\x1fProxy" ||
		all[0].Down != 60 || all[0].Connections != 1 {
		t.Fatalf("unexpected merged result: %+v", all)
	}
	health := restored.healthHistory()
	if len(health) != 2 || health[0].Latency == nil || *health[0].Latency != 17 ||
		health[1].Status != "unhealthy" || health[1].Latency != nil {
		t.Fatalf("unexpected health: %+v", health)
	}
}
