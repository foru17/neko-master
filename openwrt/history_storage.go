package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	daySeconds        = 86400
	hourSeconds       = 3600
	maxRetentionDays  = 90
	defaultStorageMiB = 16
	maxStorageMiB     = 512
	archivePrefix     = "neko-hour-"
	archiveSuffix     = ".json.gz"
	tempHistoryName   = ".neko-history.tmp"
	maxArchiveBytes   = 1 << 20
)

type archiveHour struct {
	At      int64        `json:"at"`
	Traffic bucket       `json:"traffic"`
	Rows    []detailRow  `json:"rows,omitempty"`
	Since   int64        `json:"since,omitempty"`
	Partial bool         `json:"partial,omitempty"`
	Health  *healthPoint `json:"health,omitempty"`
}

type archiveFile struct {
	name  string
	at    int64
	port  int
	bytes int64
}

type historyStorage struct {
	path      string
	mount     string
	name      string
	port      int
	days      int
	limit     int64
	mu        sync.Mutex
	cursor    int64
	recovered bool
	cache     *archiveReadCache
}

type archivedRange struct {
	Traffic []bucket
	Details detailsResponse
	Health  []healthPoint
}

type archiveReadCache struct {
	start int64
	end   int64
	data  archivedRange
}

var errHistoryQuota = errors.New("history quota cannot fit the next file")

var mountEscapes = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)

func newHistoryStorage(config settings) (*historyStorage, error) {
	if config.history == "" {
		return nil, nil
	}
	if !filepath.IsAbs(config.history) || config.retentionDays < 1 || config.retentionDays > maxRetentionDays ||
		config.storageMiB < 1 || config.storageMiB > maxStorageMiB {
		return nil, errors.New("invalid history path, retention or quota")
	}
	path := filepath.Dir(filepath.Clean(config.history))
	if path == string(os.PathSeparator) {
		return nil, errors.New("select a dedicated history folder")
	}
	mount := config.historyMount
	if mount == "" {
		parts := strings.Split(strings.TrimPrefix(filepath.ToSlash(path), "/"), "/")
		if len(parts) > 0 && (parts[0] == "mnt" || parts[0] == "media") {
			if len(parts) < 2 || parts[1] == "" {
				return nil, errors.New("select a mounted volume under /mnt or /media")
			}
			mount = "/" + parts[0] + "/" + parts[1]
		}
	}
	if mount != "" {
		clean := filepath.Clean(mount)
		rel, err := filepath.Rel(clean, path)
		if !filepath.IsAbs(clean) || clean == string(os.PathSeparator) || err != nil ||
			rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			return nil, errors.New("history folder must be inside its mount point")
		}
		mount = clean
	}
	return &historyStorage{path: path, mount: mount, name: filepath.Base(config.history),
		port: config.port, days: config.retentionDays, limit: int64(config.storageMiB) << 20}, nil
}

func mountedAt(data []byte, path string) bool {
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		fields := strings.Fields(string(line))
		if len(fields) > 6 && mountEscapes.Replace(fields[4]) == path {
			return true
		}
	}
	return false
}

// Capture the directory handle on the mounted volume before opening any files.
// A detached mount cannot redirect subsequent operations to the overlay.
func (s *historyStorage) open(create bool) (*os.Root, error) {
	if s.mount == "" {
		if create {
			if err := os.MkdirAll(s.path, 0700); err != nil {
				return nil, err
			}
		}
		return os.OpenRoot(s.path)
	}
	root, err := os.OpenRoot(s.mount)
	if err != nil {
		return nil, fmt.Errorf("waiting for history mount %s: %w", s.mount, err)
	}
	defer root.Close()
	mounts, err := os.ReadFile("/proc/self/mountinfo")
	actual, statErr := os.Stat(s.mount)
	held, rootErr := root.Stat(".")
	if err != nil || statErr != nil || rootErr != nil || !mountedAt(mounts, s.mount) || !os.SameFile(held, actual) {
		return nil, fmt.Errorf("waiting for history mount %s", s.mount)
	}
	rel, err := filepath.Rel(s.mount, s.path)
	if err != nil {
		return nil, err
	}
	if create {
		if err := root.MkdirAll(rel, 0700); err != nil {
			return nil, err
		}
	}
	return root.OpenRoot(rel)
}

func regularFile(root *os.Root, name string) (fs.FileInfo, error) {
	info, err := root.Lstat(name)
	if err == nil && !info.Mode().IsRegular() {
		return nil, fmt.Errorf("history entry %s is not a regular file", name)
	}
	return info, err
}

func fileTime(at int64) int64 { return at - at%hourSeconds }

func archiveName(port int, at int64) string {
	return archivePrefix + strconv.Itoa(port) + "-" + strconv.FormatInt(at, 10) + archiveSuffix
}

func (s *historyStorage) catalog(root *os.Root) ([]archiveFile, int64, error) {
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, 0, err
	}
	var files []archiveFile
	var used int64
	for _, entry := range entries {
		name := entry.Name()
		if name == s.name || name == s.name+".details.gz" {
			info, err := regularFile(root, name)
			if err != nil {
				return nil, 0, err
			}
			used += info.Size()
			continue
		}
		stem, ok := strings.CutPrefix(name, archivePrefix)
		if !ok || !strings.HasSuffix(stem, archiveSuffix) {
			continue
		}
		portText, timeText, _ := strings.Cut(strings.TrimSuffix(stem, archiveSuffix), "-")
		port, portErr := strconv.Atoi(portText)
		at, timeErr := strconv.ParseInt(timeText, 10, 64)
		if portErr != nil || timeErr != nil || port < 1 || port > 65535 || at <= 0 || at != fileTime(at) ||
			name != archiveName(port, at) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return nil, 0, err
		}
		files = append(files, archiveFile{name, at, port, info.Size()})
		used += info.Size()
	}
	sort.Slice(files, func(i, j int) bool { return files[i].at < files[j].at })
	return files, used, nil
}

func (s *historyStorage) prune(root *os.Root, now time.Time, incoming int64, protect string) error {
	files, used, err := s.catalog(root)
	if err != nil {
		return err
	}
	cutoff := now.Unix() - int64(s.days)*daySeconds
	for _, f := range files {
		if f.name == protect || (f.at+hourSeconds > cutoff && used+incoming <= s.limit) {
			continue
		}
		if err := root.Remove(f.name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		used -= f.bytes
		s.cache = nil
	}
	if used+incoming > s.limit {
		return errHistoryQuota
	}
	return nil
}

func (s *historyStorage) put(root *os.Root, now time.Time, name string, data []byte) error {
	info, err := regularFile(root, name)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	err = s.prune(root, now, int64(len(data)), name)
	if err == errHistoryQuota && info != nil && (name == s.name || name == s.name+".details.gz") {
		// A lower configured limit may leave a legacy checkpoint already above
		// quota. Keep the old checkpoint until its smaller replacement is durable.
		err = s.prune(root, now, int64(len(data))-info.Size(), name)
	}
	if err != nil {
		return err
	}
	out, err := root.OpenFile(tempHistoryName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tempHistoryName)
	_, err = out.Write(data)
	if err == nil {
		err = out.Sync()
	}
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := root.Rename(tempHistoryName, name); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	err = dir.Sync()
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		return nil
	}
	return err
}

func encodeCompressed(value any, limit int) ([]byte, error) {
	var out bytes.Buffer
	zip, err := gzip.NewWriterLevel(&detailLimitWriter{writer: &out, left: limit}, gzip.BestSpeed)
	if err != nil {
		return nil, err
	}
	err = json.NewEncoder(zip).Encode(value)
	if closeErr := zip.Close(); err == nil {
		err = closeErr
	}
	return out.Bytes(), err
}

func rowVolume(row detailRow) uint64 { return row.rankTally.volume() }

func (s *historyStorage) saveHours(root *os.Root, now time.Time, state *stats) error {
	if s.days == 1 {
		return nil
	}
	last := fileTime(now.Unix())
	first := fileTime(now.Unix() - daySeconds + bucketSeconds)
	health := state.details.healthHistory()
	for at := max(first, s.cursor+hourSeconds); at < last; at += hourSeconds {
		hour := archiveHour{At: at, Traffic: bucket{At: at}}
		for _, b := range state.history {
			if b.At >= at && b.At < at+hourSeconds {
				hour.Traffic.traffic = hour.Traffic.traffic.add(b.traffic)
				hour.Traffic.Connections += b.Connections
			}
		}
		for i := len(health) - 1; i >= 0; i-- {
			if second := health[i].Time / 1000; second >= at && second < at+hourSeconds {
				hour.Health = &health[i]
				break
			}
		}
		if hour.Health == nil && hour.Traffic.volume() == 0 && hour.Traffic.Connections == 0 {
			continue
		}
		details := state.details.query(at, at+hourSeconds-1)
		hour.Rows, hour.Since, hour.Partial = details.Rows, details.Since, details.Partial
		if details.Since > at+hourSeconds {
			hour.Partial = true
		}
		limit := min(maxArchiveBytes, int(s.limit/4))
		data, err := encodeCompressed(hour, limit)
		if err != nil && len(hour.Rows) > 0 {
			hour.Partial = true
			sort.Slice(hour.Rows, func(i, j int) bool { return rowVolume(hour.Rows[i]) > rowVolume(hour.Rows[j]) })
			for err != nil && len(hour.Rows) > 0 {
				hour.Rows = hour.Rows[:len(hour.Rows)/2]
				data, err = encodeCompressed(hour, limit)
			}
		}
		if err != nil {
			return err
		}
		if err := s.put(root, now, archiveName(s.port, at), data); err != nil {
			return err
		}
		s.cursor = at
		s.cache = nil
	}
	return nil
}

func (s *historyStorage) recover(root *os.Root, state *stats, now time.Time) error {
	if s.recovered {
		return nil
	}
	if info, err := regularFile(root, tempHistoryName); err == nil && info.Mode().IsRegular() {
		if err := root.Remove(tempHistoryName); err != nil {
			return err
		}
	}
	recent := stats{details: &detailStore{}}
	if err := readHistory(root.FS(), s.name, s.port, &recent, now); err != nil {
		return err
	}
	if err := recent.details.read(root.FS(), s.name+".details.gz", s.port, now); err != nil {
		return err
	}
	files, _, err := s.catalog(root)
	if err != nil {
		return err
	}
	for _, file := range files {
		if file.port == s.port && file.at < fileTime(now.Unix()) {
			s.cursor = max(s.cursor, file.at)
		}
	}
	state.mergeRecent(&recent, now)
	s.recovered = true
	return nil
}

func (s *historyStorage) save(state *stats, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, err := s.open(true)
	if err != nil {
		s.cache = nil
		return err
	}
	defer root.Close()
	if err := s.recover(root, state, now); err != nil {
		return err
	}
	detail := state.details.disk(s.port)
	limit := min(maxDetailFile, int(s.limit/4))
	data, err := encodeCompressed(detail, limit)
	for err != nil && len(detail.Buckets) > 0 {
		n := (len(detail.Buckets) + 1) / 2
		detail.Since = max(detail.Since, detail.Buckets[n-1].At+bucketSeconds)
		detail.Buckets = detail.Buckets[n:]
		data, err = encodeCompressed(detail, limit)
	}
	if err != nil {
		return err
	}
	if err := s.put(root, now, s.name+".details.gz", data); err != nil {
		return err
	}
	history, err := json.Marshal(historyFile{s.port, state.history})
	if err != nil {
		return err
	}
	if err := s.put(root, now, s.name, history); err != nil {
		return err
	}
	return s.saveHours(root, now, state)
}

func readArchive(root *os.Root, file archiveFile) (archiveHour, error) {
	var hour archiveHour
	if file.bytes > maxArchiveBytes {
		return hour, errors.New("oversized history segment")
	}
	in, err := root.Open(file.name)
	if err != nil {
		return hour, err
	}
	defer in.Close()
	zip, err := gzip.NewReader(io.LimitReader(in, maxArchiveBytes+1))
	if err != nil {
		return hour, err
	}
	defer zip.Close()
	decoder := json.NewDecoder(io.LimitReader(zip, 20<<20))
	if err = decoder.Decode(&hour); err != nil {
		return hour, err
	}
	if _, err := decoder.Token(); err != io.EOF || hour.At != file.at || hour.Traffic.At != hour.At || len(hour.Rows) > maxDetailRows {
		return hour, errors.New("invalid history segment")
	}
	return hour, nil
}

func mergeRows(merged map[detailKey]detailRow, rows []detailRow) (partial bool) {
	for _, row := range rows {
		old, exists := merged[row.detailKey]
		if !exists && len(merged) >= maxDetailRows {
			partial = true
			continue
		}
		row.rankTally = row.rankTally.add(old.rankTally)
		row.Seen = max(old.Seen, row.Seen)
		merged[row.detailKey] = row
	}
	return partial
}

func (s *historyStorage) query(start, end int64) (archivedRange, error) {
	if end < start {
		return archivedRange{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	root, err := s.open(false)
	if err != nil {
		return archivedRange{}, err
	}
	defer root.Close()
	start, end = fileTime(start), fileTime(end)
	if v := s.cache; v != nil && v.start == start && v.end == end {
		return v.data, nil
	}
	files, _, err := s.catalog(root)
	if err != nil {
		return archivedRange{}, err
	}
	result := archivedRange{}
	merged := make(map[detailKey]detailRow)
	for _, file := range slices.Backward(files) {
		if file.port != s.port || file.at < start || file.at > end {
			continue
		}
		hour, err := readArchive(root, file)
		if err != nil {
			result.Details.Partial = true
			continue
		}
		result.Traffic = append(result.Traffic, hour.Traffic)
		if hour.Health != nil {
			result.Health = append(result.Health, *hour.Health)
		}
		covered := max(hour.At, min(hour.At+hourSeconds, hour.Since))
		if len(hour.Rows) > 0 && (result.Details.Since == 0 || result.Details.Since > covered) {
			result.Details.Since = covered
		}
		result.Details.Partial = mergeRows(merged, hour.Rows) || hour.Partial || result.Details.Partial
	}
	slices.Reverse(result.Traffic)
	slices.Reverse(result.Health)
	for _, row := range merged {
		result.Details.Rows = append(result.Details.Rows, row)
	}
	s.cache = &archiveReadCache{start, end, result}
	return result, nil
}
