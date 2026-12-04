package main

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxDetailRows    = 16384
	maxRowsPerBucket = 2048
	maxDetailFile    = 6 << 20
	maxHealthPoints  = 1440
	pathSeparator    = "\x1f"
)

type detailKey struct {
	Domain  string `json:"d"`
	IP      string `json:"i,omitempty"`
	Device  string `json:"s,omitempty"`
	Country string `json:"c,omitempty"`
	Rule    string `json:"r"`
	Path    string `json:"p"`
}

type detailRow struct {
	detailKey
	rankTally
	Seen int64 `json:"t"`
}

type detailBucket struct {
	at      int64
	rows    map[detailKey]detailRow
	partial bool
}

type healthPoint struct {
	Time    int64  `json:"time"`
	Status  string `json:"status"`
	Latency *int64 `json:"latency_ms"`
	Message string `json:"message,omitempty"`
}

type detailsResponse struct {
	Rows               []detailRow `json:"rows"`
	History            []bucket    `json:"history,omitempty"`
	HistoryBefore      int64       `json:"historyBefore,omitempty"`
	ArchiveUnavailable bool        `json:"archiveUnavailable,omitempty"`
	Since              int64       `json:"since"`
	Partial            bool        `json:"partial"`
}

type detailStore struct {
	mu       sync.RWMutex
	buckets  []detailBucket
	health   []healthPoint
	rows     int
	since    int64
	buffered bool
}

func makeDetailKey(conn connection, labels [rankKinds]string) detailKey {
	var chain []string
	for _, name := range conn.Chains {
		if name = cleanLabel(name); name != "" {
			chain = append(chain, name)
		}
	}
	rule := conn.Rule
	switch {
	case len(chain) > 1:
		rule = chain[len(chain)-1]
	case rule != "" && conn.RulePayload != "":
		rule += "(" + conn.RulePayload + ")"
	case rule == "" && len(chain) == 1:
		rule = chain[0]
	case rule == "":
		rule = "DIRECT"
	}
	if len(chain) > 12 {
		chain = append(chain[:1], chain[len(chain)-11:]...)
	}
	return detailKey{cleanLabel(labels[0]), cleanLabel(labels[1]), cleanLabel(labels[2]),
		cleanLabel(labels[5]), cleanLabel(rule), strings.Join(chain, pathSeparator)}
}

func (d *detailStore) record(at, now int64, rows []detailRow, partial bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.buckets) > 0 && at < d.buckets[len(d.buckets)-1].at {
		d.buckets = nil
		d.since = 0
		d.rows = 0
	}
	if d.since == 0 {
		d.since = now
	}
	if len(d.buckets) == 0 || d.buckets[len(d.buckets)-1].at != at {
		d.buckets = append(d.buckets, detailBucket{at: at})
	}
	b := &d.buckets[len(d.buckets)-1]
	b.partial = b.partial || partial
	if b.rows == nil && len(rows) > 0 {
		b.rows = make(map[detailKey]detailRow)
	}
	for _, row := range rows {
		old, exists := b.rows[row.detailKey]
		if !exists {
			if len(b.rows) >= maxRowsPerBucket {
				b.partial = true
				continue
			}
			d.rows++
		}
		row.rankTally = row.rankTally.add(old.rankTally)
		b.rows[row.detailKey] = row
	}
	d.trim(at)
}

func (d *detailStore) trim(at int64) {
	count := historyCount
	if d.buffered {
		count = bufferedDetailBuckets
	}
	first := at - int64(count-1)*bucketSeconds
	n := 0
	for n < len(d.buckets) && (d.buckets[n].at < first || d.rows > maxDetailRows) {
		d.rows -= len(d.buckets[n].rows)
		if d.buckets[n].at >= first {
			d.since = max(d.since, d.buckets[n].at+bucketSeconds)
		}
		n++
	}
	d.buckets = slices.Delete(d.buckets, 0, n)
}

func (d *detailStore) query(start, end int64) detailsResponse {
	d.mu.RLock()
	defer d.mu.RUnlock()
	result := detailsResponse{Since: d.since, Rows: []detailRow{}}
	merged := make(map[detailKey]detailRow)
	for _, b := range d.buckets {
		if start > end || b.at+bucketSeconds <= start || b.at > end {
			continue
		}
		result.Partial = result.Partial || b.partial
		for key, row := range b.rows {
			old := merged[key]
			row.rankTally = row.rankTally.add(old.rankTally)
			row.Seen = max(old.Seen, row.Seen)
			merged[key] = row
		}
	}
	for _, row := range merged {
		result.Rows = append(result.Rows, row)
	}
	return result
}

func (d *detailStore) recordHealth(now time.Time, latency time.Duration, message string) bool {
	at := now.Truncate(time.Minute).UnixMilli()
	d.mu.Lock()
	defer d.mu.Unlock()
	n := len(d.health)
	if n > 0 && d.health[n-1].Time > at {
		d.health = nil
		n = 0
	}
	if n > 0 && d.health[n-1].Time == at {
		return false
	}
	point := healthPoint{Time: at, Status: "unhealthy", Message: message}
	if message == "" {
		ms := latency.Milliseconds()
		point.Status, point.Latency = "healthy", &ms
	}
	limit := maxHealthPoints
	if d.buffered {
		limit = bufferedDetailBuckets * bucketSeconds / 60
	}
	if n >= limit {
		d.health = slices.Delete(d.health, 0, 1)
	}
	d.health = append(d.health, point)
	return true
}

func (d *detailStore) healthHistory() []healthPoint {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return slices.Clone(d.health)
}

type detailDiskBucket struct {
	At                 int64       `json:"at"`
	Rows               []detailRow `json:"rows"`
	History            []bucket    `json:"history,omitempty"`
	HistoryBefore      int64       `json:"historyBefore,omitempty"`
	ArchiveUnavailable bool        `json:"archiveUnavailable,omitempty"`
	Partial            bool        `json:"partial,omitempty"`
}

type detailDisk struct {
	Port    int                `json:"port"`
	Since   int64              `json:"since"`
	Buckets []detailDiskBucket `json:"buckets"`
	Health  []healthPoint      `json:"health"`
}

type detailLimitWriter struct {
	writer io.Writer
	left   int
}

func (w *detailLimitWriter) Write(p []byte) (int, error) {
	if len(p) > w.left {
		return 0, errors.New("detail history exceeds its storage limit")
	}
	w.left -= len(p)
	return w.writer.Write(p)
}

func (d *detailStore) disk(port int) detailDisk {
	d.mu.RLock()
	defer d.mu.RUnlock()
	saved := detailDisk{Port: port, Since: d.since, Health: slices.Clone(d.health)}
	for _, b := range d.buckets {
		entry := detailDiskBucket{At: b.at, Partial: b.partial}
		for _, row := range b.rows {
			entry.Rows = append(entry.Rows, row)
		}
		saved.Buckets = append(saved.Buckets, entry)
	}
	return saved
}

// Retained for round-trip compatibility with the original data file.
func (d *detailStore) save(path string, port int) error {
	saved := d.disk(port)
	tmp := path + ".new"
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	zip := gzip.NewWriter(&detailLimitWriter{writer: file, left: maxDetailFile})
	err = writeDetailRows(zip, `{"port":`+strconv.Itoa(saved.Port)+`,"since":`+
		strconv.FormatInt(saved.Since, 10)+`,"health":`,
		`,"buckets":[`, [][]healthPoint{saved.Health})
	if err == nil {
		err = writeDetailRows(zip, "", "]}", saved.Buckets)
	}
	if closeErr := zip.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (d *detailStore) load(path string, port int, now time.Time) error {
	return d.read(os.DirFS(filepath.Dir(path)), filepath.Base(path), port, now)
}

func (d *detailStore) read(source fs.FS, name string, port int, now time.Time) error {
	file, err := source.Open(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	zip, err := gzip.NewReader(io.LimitReader(file, maxDetailFile+1))
	if err != nil {
		return err
	}
	defer zip.Close()
	decoder := json.NewDecoder(io.LimitReader(zip, 30<<20))
	var saved detailDisk
	if err := decoder.Decode(&saved); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("invalid detail history")
	}
	if saved.Port != port {
		return nil
	}
	current := bucketAt(now)
	first := current - (historyCount-1)*bucketSeconds
	for _, entry := range saved.Buckets {
		if entry.At < first || entry.At > current || entry.At%bucketSeconds != 0 ||
			len(entry.Rows) > maxRowsPerBucket || d.rows+len(entry.Rows) > maxDetailRows ||
			(len(d.buckets) > 0 && entry.At <= d.buckets[len(d.buckets)-1].at) {
			continue
		}
		b := detailBucket{entry.At, make(map[detailKey]detailRow, len(entry.Rows)), entry.Partial}
		for _, row := range entry.Rows {
			b.rows[row.detailKey] = row
		}
		d.rows += len(b.rows)
		d.buckets = append(d.buckets, b)
	}
	for _, point := range saved.Health {
		if point.Time >= now.Add(-24*time.Hour).UnixMilli() && point.Time <= now.UnixMilli() &&
			len(d.health) < maxHealthPoints &&
			(len(d.health) == 0 || point.Time > d.health[len(d.health)-1].Time) {
			d.health = append(d.health, point)
		}
	}
	if len(d.buckets) != 0 {
		d.since = min(saved.Since, now.Unix())
	}
	return nil
}

// Encode one entry at a time so concurrent range requests do not allocate a second full JSON document.
func writeDetailRows[T any](out io.Writer, prefix, suffix string, rows []T) error {
	if _, err := io.WriteString(out, prefix); err != nil {
		return err
	}
	encoder := json.NewEncoder(out)
	for i, row := range rows {
		if i > 0 {
			if _, err := io.WriteString(out, ","); err != nil {
				return err
			}
		}
		if err := encoder.Encode(row); err != nil {
			return err
		}
	}
	_, err := io.WriteString(out, suffix)
	return err
}

// Merge a recovered checkpoint with samples taken while storage was unavailable.
func (d *detailStore) mergeRecent(old *detailStore, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	byTime := make(map[int64]detailBucket, len(old.buckets)+len(d.buckets))
	for _, entry := range old.buckets {
		byTime[entry.at] = entry
	}
	for _, entry := range d.buckets {
		record, exists := byTime[entry.at]
		if !exists {
			byTime[entry.at] = entry
			continue
		}
		record.partial = record.partial || entry.partial
		for key, row := range entry.rows {
			prev, found := record.rows[key]
			if !found && len(record.rows) >= maxRowsPerBucket {
				record.partial = true
				continue
			}
			row.rankTally = row.rankTally.add(prev.rankTally)
			row.Seen = max(row.Seen, prev.Seen)
			record.rows[key] = row
		}
		byTime[entry.at] = record
	}
	d.buckets = d.buckets[:0]
	d.rows = 0
	for _, entry := range byTime {
		d.buckets = append(d.buckets, entry)
		d.rows += len(entry.rows)
	}
	sort.Slice(d.buckets, func(i, j int) bool { return d.buckets[i].at < d.buckets[j].at })
	if d.since == 0 || old.since != 0 && old.since < d.since {
		d.since = old.since
	}
	d.trim(bucketAt(now))

	health := make(map[int64]healthPoint)
	for _, point := range append(old.health, d.health...) {
		if point.Time >= now.Add(-24*time.Hour).UnixMilli() && point.Time <= now.UnixMilli() {
			health[point.Time] = point
		}
	}
	d.health = d.health[:0]
	for _, point := range health {
		d.health = append(d.health, point)
	}
	sort.Slice(d.health, func(i, j int) bool { return d.health[i].Time < d.health[j].Time })
}

// A completed save moves this hour from the buffer to disk.
func (d *detailStore) discardHour(at int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.buckets = slices.DeleteFunc(d.buckets, func(b detailBucket) bool {
		if fileTime(b.at) != at {
			return false
		}
		d.rows -= len(b.rows)
		return true
	})
	d.health = slices.DeleteFunc(d.health, func(h healthPoint) bool { return fileTime(h.Time/1000) == at })
	if len(d.buckets) > 0 {
		d.since = d.buckets[0].at
	} else {
		d.since = 0
	}
}
