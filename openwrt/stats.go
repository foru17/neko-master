package main

import (
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	bucketSeconds = 5 * 60
	historyCount  = 24 * 60 * 60 / bucketSeconds
	rankCount     = 60 * 60 / bucketSeconds
	rankKinds     = 6
	maxRankKeys   = 96
	maxRankRows   = 15
	maxLabelBytes = 96
)

type bucket struct {
	At int64 `json:"at"`
	traffic
	Connections uint64 `json:"connections,omitempty"`
}

type rankTally struct {
	traffic
	Connections uint64 `json:"connections,omitempty"`
}

func (r rankTally) add(other rankTally) rankTally {
	return rankTally{r.traffic.add(other.traffic), r.Connections + other.Connections}
}

type rankEntry struct {
	Label string `json:"label"`
	rankTally
}

type rankBucket struct {
	at   int64
	rows [rankKinds]map[string]rankTally
}

type counters struct {
	start string
	traffic
	counted bool
}

type stats struct {
	geo           *countryLookup
	details       *detailStore
	history       []bucket
	ranking       [rankCount]rankBucket
	previous      map[string]counters
	total         traffic
	lastSample    time.Time
	retentionDays int
	storageStatus string
	skipRanks     bool
}

type dashboard struct {
	Status        string                 `json:"status"`
	Message       string                 `json:"message,omitempty"`
	Updated       int64                  `json:"updated"`
	LastOK        int64                  `json:"lastOK,omitempty"`
	Interval      int                    `json:"interval"`
	Active        int                    `json:"active"`
	Partial       bool                   `json:"partial"`
	Rate          traffic                `json:"rate"`
	Day           traffic                `json:"day"`
	History       []bucket               `json:"history"`
	Ranks         [rankKinds][]rankEntry `json:"ranks"`
	RankCounts    [rankKinds]int         `json:"rankCounts"`
	RetentionDays int                    `json:"retentionDays,omitempty"`
	StorageStatus string                 `json:"storageStatus,omitempty"`
	BucketSize    int                    `json:"bucketSize"`
}

func bucketAt(now time.Time) int64 {
	return now.Truncate(bucketSeconds * time.Second).Unix()
}

func (s *stats) clearExpired(now time.Time) bool {
	current := bucketAt(now)
	first := current - (historyCount-1)*bucketSeconds
	kept := s.history[:0]
	for _, item := range s.history {
		if item.At >= first && item.At <= current {
			kept = append(kept, item)
		}
	}
	changed := len(kept) != len(s.history)
	s.history = kept
	return changed
}

func (s *stats) recordHistory() bool {
	return s.storageStatus != "unavailable" && s.storageStatus != "disabled"
}

func (s *stats) record(current sample, now time.Time) (traffic, bool) {
	changed := s.clearExpired(now)
	since := now.Sub(s.lastSample).Seconds()
	var rate traffic
	var batch traffic
	if !s.lastSample.IsZero() && since > 0 {
		batch = current.total.delta(s.total)
		rate = traffic{uint64(float64(batch.Up) / since), uint64(float64(batch.Down) / since)}
	}
	var newConnections uint64
	newFlows := make(map[string]counters, len(current.connections))
	at := bucketAt(now)
	index := (at%int64(rankCount*bucketSeconds) + int64(rankCount*bucketSeconds)) % int64(rankCount*bucketSeconds) / bucketSeconds
	rank := &s.ranking[index]
	if rank.at != at {
		*rank = rankBucket{at: at}
	}
	reset := current.total.Up < s.total.Up || current.total.Down < s.total.Down
	var detailRows []detailRow
	for _, conn := range current.connections {
		if _, duplicate := newFlows[conn.ID]; duplicate {
			continue
		}
		if len(conn.Start) > 48 {
			conn.Start = ""
		}
		next := traffic{conn.Upload, conn.Download}
		var moved traffic
		old, exists := s.previous[conn.ID]
		continuous := exists && old.start == conn.Start && !reset
		counted := false
		if continuous && next.Up >= old.Up && next.Down >= old.Down {
			moved = next.delta(old.traffic)
			counted = old.counted
		} else if !s.lastSample.IsZero() && (reset || continuous || conn.startedAfter(s.lastSample)) {
			moved = next
		} else {
			counted = next.volume() > 0
		}
		if moved.volume() > 0 && s.recordHistory() {
			var connections uint64
			if !counted {
				connections = 1
				newConnections++
				counted = true
			}
			labels := conn.labels(s.geo)
			amount := rankTally{moved, connections}
			if !s.skipRanks {
				rank.record(labels, amount)
			}
			if s.details != nil {
				detailRows = append(detailRows, detailRow{makeDetailKey(conn, labels), amount, now.Unix()})
			}
		}
		newFlows[conn.ID] = counters{conn.Start, next, counted}
	}
	if s.details != nil && s.recordHistory() {
		s.details.record(at, now.Unix(), detailRows, current.active > maxTrackedFlows)
		changed = changed || len(detailRows) > 0
	}
	if s.recordHistory() && (batch.volume() > 0 || newConnections > 0) {
		if len(s.history) > 0 && s.history[len(s.history)-1].At == at {
			last := &s.history[len(s.history)-1]
			last.traffic = last.traffic.add(batch)
			last.Connections += newConnections
		} else {
			s.history = append(s.history, bucket{at, batch, newConnections})
		}
		changed = true
	}
	s.previous = newFlows
	s.lastSample = now
	s.total = current.total
	return rate, changed
}

func (b *rankBucket) record(labels [rankKinds]string, moved rankTally) {
	for i, raw := range labels {
		label := cleanLabel(raw)
		if label == "" {
			continue
		}
		if b.rows[i] == nil {
			b.rows[i] = make(map[string]rankTally)
		}
		value, exists := b.rows[i][label]
		if exists || len(b.rows[i]) < maxRankKeys {
			b.rows[i][label] = value.add(moved)
		}
	}
}

func cleanLabel(raw string) string {
	label := strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, raw))
	if len(label) <= maxLabelBytes {
		return label
	}
	end := maxLabelBytes
	for !utf8.RuneStart(label[end]) {
		end--
	}
	return label[:end]
}

func (s *stats) view(now time.Time, status, message string, interval, active int, rate traffic) dashboard {
	result := dashboard{
		Status: status, Message: message, Updated: now.Unix(), Interval: interval,
		Active: active, RetentionDays: s.retentionDays, StorageStatus: s.storageStatus, Partial: active > maxTrackedFlows, Rate: rate, History: s.history, BucketSize: bucketSeconds,
	}
	if !s.lastSample.IsZero() {
		result.LastOK = s.lastSample.Unix()
	}
	for _, item := range s.history {
		result.Day = result.Day.add(item.traffic)
	}
	at := bucketAt(now)
	for i := range result.Ranks {
		sum := make(map[string]rankTally)
		for _, window := range s.ranking {
			if window.at > at || window.at <= at-rankCount*bucketSeconds {
				continue
			}
			for label, amount := range window.rows[i] {
				sum[label] = sum[label].add(amount)
			}
		}
		result.RankCounts[i] = len(sum)
		rows := make([]rankEntry, 0, len(sum))
		for label, amount := range sum {
			rows = append(rows, rankEntry{label, amount})
		}
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].volume() == rows[j].volume() {
				return rows[i].Label < rows[j].Label
			}
			return rows[i].volume() > rows[j].volume()
		})
		if len(rows) > maxRankRows {
			rows = rows[:maxRankRows]
		}
		result.Ranks[i] = rows
	}
	return result
}

func (s *stats) mergeRecent(old *stats, now time.Time) {
	buckets := make(map[int64]bucket, len(old.history)+len(s.history))
	for _, point := range old.history {
		buckets[point.At] = point
	}
	for _, point := range s.history {
		prior := buckets[point.At]
		point.traffic = point.traffic.add(prior.traffic)
		point.Connections += prior.Connections
		buckets[point.At] = point
	}
	s.history = s.history[:0]
	for _, point := range buckets {
		s.history = append(s.history, point)
	}
	sort.Slice(s.history, func(i, j int) bool { return s.history[i].At < s.history[j].At })
	s.clearExpired(now)
	s.details.mergeRecent(old.details, now)
}
