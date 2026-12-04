package main

import (
	"bytes"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func newTestStorage(t *testing.T, dir string, days int) *historyStorage {
	t.Helper()
	config := settings{port: 9090, history: filepath.Join(dir, "history.json"), retentionDays: days, storageMiB: 1}
	store, err := newHistoryStorage(config)
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func TestHistoryStorageRestoresAndArchives(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "another partition")
	s := newTestStorage(t, dir, 90)
	now := time.Unix(1800000000, 0).Truncate(time.Hour).Add(30 * time.Minute)
	last := now.Add(-time.Hour)
	state := stats{history: []bucket{{At: bucketAt(last), traffic: traffic{Down: 71}, Connections: 1},
		{At: bucketAt(now), traffic: traffic{Down: 19}}}, details: &detailStore{}}
	state.details.record(bucketAt(last), last.Unix(), []detailRow{{
		detailKey: detailKey{Domain: "example.test", Path: "DIRECT", Rule: "Match"},
		rankTally: rankTally{traffic: traffic{Down: 71}, Connections: 1}, Seen: last.Unix(),
	}}, false)
	state.details.recordHealth(last, 2*time.Millisecond, "")
	if err := s.save(&state, now); err != nil {
		t.Fatal(err)
	}
	initial, err := s.query(last.Unix(), last.Unix())
	if err != nil || len(initial.Traffic) != 1 || initial.Traffic[0].Down != 71 ||
		len(initial.Details.Rows) != 1 || len(initial.Health) != 1 {
		t.Fatalf("unexpected archive: %+v %v", initial, err)
	}

	restarted := newTestStorage(t, dir, 90)
	state = stats{history: []bucket{{At: bucketAt(now), traffic: traffic{Down: 4}}}, details: &detailStore{}}
	if err := restarted.save(&state, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(state.history) != 2 || state.history[1].Down != 23 {
		t.Fatalf("incorrect recovery with pending samples: %+v", state.history)
	}
	after, err := restarted.query(last.Unix(), last.Unix())
	if err != nil || len(after.Traffic) != 1 || after.Traffic[0].Down != 71 {
		t.Fatalf("closed hour duplicated on restart: %+v %v", after, err)
	}
}

func TestHistoryQuotaAndExpirationTouchOnlyOwnedFiles(t *testing.T) {
	dir := t.TempDir()
	s := newTestStorage(t, dir, 30)
	root, err := s.open(true)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	now := time.Unix(1800000000, 0).Truncate(time.Hour)
	data := bytes.Repeat([]byte{'x'}, 400<<10)
	names := []string{
		archiveName(s.port, now.Add(-31*24*time.Hour).Unix()),
		archiveName(s.port, now.Add(-20*24*time.Hour).Unix()),
		archiveName(s.port, now.Add(-10*24*time.Hour).Unix()),
		archiveName(s.port, now.Add(-time.Hour).Unix()),
	}
	for _, name := range []string{names[0], names[1], names[2], "photos.gz"} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.put(root, now, names[3], data); err != nil {
		t.Fatal(err)
	}
	for _, name := range names[:2] {
		if _, err := root.Stat(name); !os.IsNotExist(err) {
			t.Errorf("%s should have been pruned (%v)", name, err)
		}
	}
	for _, name := range []string{names[2], names[3], "photos.gz"} {
		if _, err := root.Stat(name); err != nil {
			t.Errorf("%s should remain: %v", name, err)
		}
	}
	if _, used, err := s.catalog(root); err != nil || used != int64(len(data))*2 || used > s.limit {
		t.Fatalf("unexpected disk allocation: %d %v", used, err)
	}
}

func TestRequiredMountDoesNotCreateFallbackDirectory(t *testing.T) {
	base := t.TempDir()
	tgt := filepath.Join(base, "logs")
	store, err := newHistoryStorage(settings{port: 9090, history: filepath.Join(tgt, "history.json"),
		historyMount: base, retentionDays: 30, storageMiB: 1})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.open(true); err == nil {
		t.Fatal("unexpectedly opened an unmounted directory")
	}
	if _, err := os.Stat(tgt); !os.IsNotExist(err) {
		t.Fatal("fallback directory was created")
	}
	mounts := []byte("35 12 8:1 / /mnt/My\\040Disk rw - ext4 /dev/sda1 rw\n")
	if !mountedAt(mounts, "/mnt/My Disk") || mountedAt(mounts, "/mnt/My") {
		t.Fatal("mount matching failed")
	}
}

func TestLongRangeCombinesArchiveAndRecentWithoutOverlap(t *testing.T) {
	dir := t.TempDir()
	s := newTestStorage(t, dir, 60)
	now := time.Unix(1800000000, 0).Truncate(time.Hour).Add(30 * time.Minute)
	old := fileTime(now.Unix() - daySeconds)
	hot := now.Add(-time.Hour)
	root, err := s.open(true)
	if err != nil {
		t.Fatal(err)
	}
	row := detailRow{detailKey: detailKey{Domain: "same"}, rankTally: rankTally{traffic: traffic{Down: 12}}, Seen: old}
	data, err := encodeCompressed(archiveHour{At: old, Since: old, Traffic: bucket{At: old, traffic: traffic{Down: 20}}, Rows: []detailRow{row}}, maxArchiveBytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.put(root, now, archiveName(s.port, old), data); err != nil {
		t.Fatal(err)
	}
	root.Close()
	d := &detailStore{}
	d.record(old, old, []detailRow{row}, false)
	row.Down, row.Seen = 8, hot.Unix()
	d.record(bucketAt(hot), hot.Unix(), []detailRow{row}, false)
	p := webPanel{storage: s, details: d}
	start := now.Add(-35 * 24 * time.Hour).Unix()
	req := httptest.NewRequest("GET", "/?start="+strconv.FormatInt(start, 10)+"&end="+strconv.FormatInt(now.Unix(), 10), nil)
	_, _, valid := p.readRange(req, now.Unix())
	if !valid {
		t.Fatal("configured long range rejected")
	}
	got := p.trafficDetails(start, now.Unix(), now.Unix())
	if len(got.Rows) != 1 || got.Rows[0].Down != 20 || len(got.History) != 1 || got.HistoryBefore != old+hourSeconds {
		t.Fatalf("unexpected combined range: %+v", got)
	}
}
