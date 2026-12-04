package main

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"slices"
	"sort"
	"strconv"
	"time"
)

const (
	recentPrefix          = "neko-recent-"
	bufferedDetailBuckets = 2
	maxQueryRows          = 8192
	maxRecentBytes        = 2 << 20
)

func recentName(port int, at int64) string {
	return recentPrefix + strconv.Itoa(port) + "-" + strconv.FormatInt(at, 10) + archiveSuffix
}

func readRecent(root *os.Root, name string) (detailDisk, error) {
	var data detailDisk
	info, err := regularFile(root, name)
	if err != nil {
		return data, err
	}
	if info.Size() > maxRecentBytes {
		return data, errors.New("oversized recent history file")
	}
	in, err := root.Open(name)
	if err != nil {
		return data, err
	}
	defer in.Close()
	zip, err := gzip.NewReader(io.LimitReader(in, maxRecentBytes+1))
	if err != nil {
		return data, err
	}
	defer zip.Close()
	decoder := json.NewDecoder(io.LimitReader(zip, 20<<20))
	if err := decoder.Decode(&data); err != nil {
		return data, err
	}
	if _, err := decoder.Token(); err != io.EOF || len(data.Buckets) > hourSeconds/bucketSeconds ||
		len(data.Health) > 60 {
		return data, errors.New("invalid recent history file")
	}
	for _, b := range data.Buckets {
		if len(b.Rows) > maxRowsPerBucket {
			return data, errors.New("oversized recent bucket")
		}
	}
	return data, nil
}

func splitRecent(data detailDisk) map[int64]detailDisk {
	parts := make(map[int64]detailDisk)
	for _, b := range data.Buckets {
		at := fileTime(b.At)
		part := parts[at]
		part.Port = data.Port
		part.Since = max(at, min(data.Since, b.At))
		part.Buckets = append(part.Buckets, b)
		parts[at] = part
	}
	for _, h := range data.Health {
		at := fileTime(h.Time / 1000)
		part := parts[at]
		part.Port = data.Port
		if part.Since == 0 {
			part.Since = at
		}
		part.Health = append(part.Health, h)
		parts[at] = part
	}
	return parts
}

// The files contain completed deltas. Merging the next delta keeps exact
// five-minute resolution while rewriting at most a single recent hour.
func combineRecent(old, next detailDisk) detailDisk {
	result := next
	if next.Since == 0 || (old.Since != 0 && old.Since < next.Since) {
		result.Since = old.Since
	}
	byTime := make(map[int64]detailDiskBucket)
	for _, b := range old.Buckets {
		byTime[b.At] = b
	}
	for _, b := range next.Buckets {
		prior, exists := byTime[b.At]
		if !exists {
			byTime[b.At] = b
			continue
		}
		rows := make(map[detailKey]detailRow, len(prior.Rows))
		for _, row := range prior.Rows {
			rows[row.detailKey] = row
		}
		prior.Partial = prior.Partial || b.Partial
		for _, row := range b.Rows {
			previous, exists := rows[row.detailKey]
			if !exists && len(rows) >= maxRowsPerBucket {
				prior.Partial = true
				continue
			}
			row.rankTally = row.rankTally.add(previous.rankTally)
			row.Seen = max(row.Seen, previous.Seen)
			rows[row.detailKey] = row
		}
		prior.Rows = make([]detailRow, 0, len(rows))
		for _, row := range rows {
			prior.Rows = append(prior.Rows, row)
		}
		byTime[b.At] = prior
	}
	result.Buckets = make([]detailDiskBucket, 0, len(byTime))
	for _, b := range byTime {
		result.Buckets = append(result.Buckets, b)
	}
	sort.Slice(result.Buckets, func(i, j int) bool { return result.Buckets[i].At < result.Buckets[j].At })
	health := make(map[int64]healthPoint)
	for _, points := range [][]healthPoint{old.Health, next.Health} {
		for _, h := range points {
			health[h.Time] = h
		}
	}
	result.Health = make([]healthPoint, 0, len(health))
	for _, h := range health {
		result.Health = append(result.Health, h)
	}
	sort.Slice(result.Health, func(i, j int) bool { return result.Health[i].Time < result.Health[j].Time })
	return result
}

func (s *historyStorage) putRecent(root *os.Root, now time.Time, name string, data detailDisk) error {
	limit := min(maxRecentBytes, int(s.limit/4))
	content, err := encodeCompressed(data, limit)
	for err != nil && len(data.Buckets) > 0 {
		largest := 0
		for i, b := range data.Buckets {
			if len(b.Rows) > len(data.Buckets[largest].Rows) {
				largest = i
			}
		}
		b := &data.Buckets[largest]
		if len(b.Rows) == 0 {
			break
		}
		sort.Slice(b.Rows, func(i, j int) bool { return rowVolume(b.Rows[i]) > rowVolume(b.Rows[j]) })
		b.Rows = b.Rows[:len(b.Rows)/2]
		b.Partial = true
		content, err = encodeCompressed(data, limit)
	}
	if err != nil {
		return err
	}
	return s.put(root, now, name, content)
}

func (s *historyStorage) migrateRecent(root *os.Root, now time.Time) error {
	legacyName := s.name + ".details.gz"
	if _, err := regularFile(root, legacyName); errors.Is(err, fs.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	legacy := &detailStore{}
	if err := legacy.read(root.FS(), legacyName, s.port, now); err != nil {
		return err
	}
	parts := splitRecent(legacy.disk(s.port))
	hours := make([]int64, 0, len(parts))
	for at := range parts {
		hours = append(hours, at)
	}
	slices.Sort(hours)
	for _, at := range hours {
		name := recentName(s.port, at)
		if _, err := regularFile(root, name); err == nil {
			continue // An interrupted migration already committed this hour.
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err := s.putRecent(root, now, name, parts[at]); err != nil {
			return err
		}
	}
	return root.Remove(legacyName)
}

func (s *historyStorage) flushRecent(root *os.Root, now time.Time, pending *detailStore) error {
	for at, delta := range splitRecent(pending.disk(s.port)) {
		name := recentName(s.port, at)
		current, err := readRecent(root, name)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		next := combineRecent(current, delta)
		if err := s.putRecent(root, now, name, next); err != nil {
			return err
		}
		pending.discardHour(at)
	}
	return nil
}

func (s *historyStorage) recent(root *os.Root, pending *detailStore, start, end int64) (detailsResponse, []healthPoint) {
	result := detailsResponse{Rows: []detailRow{}}
	if end < start {
		return result, nil
	}
	merged := make(map[detailKey]detailRow)
	health := make(map[int64]healthPoint)
	add := func(disk detailDisk) {
		if disk.Port != s.port {
			return
		}
		for _, b := range disk.Buckets {
			if b.At+bucketSeconds <= start || b.At > end {
				continue
			}
			if result.Since == 0 || result.Since > max(b.At, disk.Since) {
				result.Since = max(b.At, disk.Since)
			}
			result.Partial = mergeRows(merged, b.Rows) || b.Partial || result.Partial
		}
		for _, h := range disk.Health {
			if h.Time >= start*1000 && h.Time < (end+1)*1000 {
				health[h.Time] = h
			}
		}
	}
	for at := fileTime(end); at >= fileTime(start); at -= hourSeconds {
		disk, err := readRecent(root, recentName(s.port, at))
		if err == nil {
			add(disk)
		} else if !errors.Is(err, fs.ErrNotExist) {
			result.Partial = true
		}
	}
	if pending != nil {
		add(pending.disk(s.port))
	}
	for _, row := range merged {
		result.Rows = append(result.Rows, row)
	}
	points := make([]healthPoint, 0, len(health))
	for _, h := range health {
		points = append(points, h)
	}
	sort.Slice(points, func(i, j int) bool { return points[i].Time < points[j].Time })
	return result, points
}

func (s *historyStorage) queryRecent(pending *detailStore, start, end int64) (detailsResponse, []healthPoint, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, err := s.open(false)
	if err != nil {
		return detailsResponse{Rows: []detailRow{}, ArchiveUnavailable: true}, nil, err
	}
	defer root.Close()
	data, health := s.recent(root, pending, start, end)
	return data, health, nil
}
