package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRecentDiskHistoryReleasesBufferAndSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	s := newTestStorage(t, dir, 1)
	now := time.Unix(1800000000, 0).Truncate(time.Hour).Add(15 * time.Minute)
	state := stats{details: &detailStore{buffered: true}}
	key := detailKey{Domain: "history.neko.test", Path: "DIRECT"}
	row := detailRow{detailKey: key, rankTally: rankTally{traffic: traffic{Down: 91}}, Seen: now.Unix()}
	state.details.record(bucketAt(now), now.Unix(), []detailRow{row}, false)
	state.details.recordHealth(now, 5*time.Millisecond, "")
	if err := s.save(&state, now); err != nil {
		t.Fatal(err)
	}
	if state.details.rows != 0 || len(state.details.buckets) != 0 || len(state.details.health) != 0 {
		t.Fatal("persisted samples remain in the write buffer")
	}

	reboot := newTestStorage(t, dir, 1)
	fresh := &detailStore{buffered: true}
	row.Down = 9
	fresh.record(bucketAt(now), now.Add(10*time.Second).Unix(), []detailRow{row}, false)
	before, health, err := reboot.queryRecent(fresh, now.Unix(), now.Unix()+60)
	if err != nil || len(before.Rows) != 1 || before.Rows[0].Down != 100 || len(health) != 1 {
		t.Fatalf("pending plus persisted: %+v %d %v", before, len(health), err)
	}
	if err := reboot.save(&stats{details: fresh}, now.Add(10*time.Second)); err != nil {
		t.Fatal(err)
	}
	after, _, err := reboot.queryRecent(fresh, now.Unix(), now.Unix()+60)
	if err != nil || len(after.Rows) != 1 || after.Rows[0].Down != 100 || fresh.rows != 0 {
		t.Fatalf("disk round trip: %+v %v", after, err)
	}
}

func TestLegacyHistoryMigratesWithoutKeepingRowsInMemory(t *testing.T) {
	dir := t.TempDir()
	store := newTestStorage(t, dir, 1)
	now := time.Unix(1800000000, 0).Truncate(time.Hour).Add(30 * time.Minute)
	legacy := &detailStore{}
	row := detailRow{detailKey: detailKey{Domain: "legacy.neko.test"}, rankTally: rankTally{traffic: traffic{Down: 33}}, Seen: now.Unix()}
	legacy.record(bucketAt(now), now.Unix(), []detailRow{row}, false)
	file := filepath.Join(dir, "history.json.details.gz")
	if err := legacy.save(file, store.port); err != nil {
		t.Fatal(err)
	}
	root, err := store.open(true)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	state := stats{details: &detailStore{buffered: true}}
	if err := store.recover(root, &state, now); err != nil {
		t.Fatal(err)
	}
	if state.details.rows != 0 {
		t.Fatal("migration loaded historical samples into the live buffer")
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("old checkpoint was not replaced")
	}
	history, _, err := store.queryRecent(state.details, now.Unix(), now.Unix()+60)
	if err != nil || len(history.Rows) != 1 || history.Rows[0].Down != 33 {
		t.Fatalf("migration did not preserve records: %+v %v", history, err)
	}
}

func TestUnavailableStorageDoesNotBufferHistory(t *testing.T) {
	state := stats{storageStatus: "unavailable", details: &detailStore{buffered: true}, skipRanks: true}
	now := time.Unix(1800000000, 0)
	state.record(sample{total: traffic{Down: 10}}, now)
	rate, _ := state.record(sample{total: traffic{Down: 110}}, now.Add(time.Second))
	if rate.Down != 100 || state.details.rows != 0 || len(state.history) != 0 {
		t.Fatalf("only live counters should update: rate=%+v details=%d", rate, state.details.rows)
	}
}
