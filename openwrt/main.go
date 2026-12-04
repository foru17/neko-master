package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const (
	maxHistoryBytes   = 32 << 10
	maxDashboardBytes = 48 << 10
	saveInterval      = 15 * time.Minute
)

type settings struct {
	port      int
	interval  int
	runtime   string
	history   string
	webListen string
	webInfo   string
	webKey    string
}

type historyFile struct {
	Port    int      `json:"port"`
	Buckets []bucket `json:"buckets"`
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "web-ticket" {
		issueTicket(os.Stdout)
		return
	}
	config := settings{}
	flag.IntVar(&config.port, "port", 9090, "Mihomo controller port on 127.0.0.1")
	flag.IntVar(&config.interval, "interval", 5, "poll interval in seconds (2–60)")
	flag.StringVar(&config.runtime, "snapshot", "/var/run/neko-lite/status.json", "LuCI snapshot path")
	flag.StringVar(&config.history, "history", "", "persistent history path; empty to keep history in memory")
	flag.StringVar(&config.webListen, "web-listen", "", "independent Web UI listener (LAN IPv4:port)")
	flag.StringVar(&config.webInfo, "web-info", webInfo, "LuCI Web UI address file")
	flag.StringVar(&config.webKey, "web-key", webKey, "Web UI authentication key file")
	flag.Parse()

	if config.port < 1 || config.port > 65535 || config.interval < 2 || config.interval > 60 || config.runtime == "" {
		log.Fatal("invalid port, interval, or snapshot path")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, config); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context, config settings) error {
	if err := os.MkdirAll(filepath.Dir(config.runtime), 0700); err != nil {
		return fmt.Errorf("create snapshot directory: %w", err)
	}
	defer os.Remove(config.runtime)
	if config.history != "" {
		if err := os.MkdirAll(filepath.Dir(config.history), 0700); err != nil {
			return fmt.Errorf("create history directory: %w", err)
		}
	}
	geo := openCountryLookup()
	defer geo.close()
	state := stats{geo: geo, details: &detailStore{}}
	if config.history != "" {
		if err := loadHistory(config, &state, time.Now()); err != nil {
			log.Printf("history unavailable: %v", err)
		}
		if err := state.details.load(config.history+".details.gz", config.port, time.Now()); err != nil {
			log.Printf("detail history unavailable: %v", err)
		}
	}

	interval := time.Duration(config.interval) * time.Second
	timeout := min(3*time.Second, interval*3/4)
	transport := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: timeout}).DialContext,
		MaxIdleConnsPerHost: 1,
		IdleConnTimeout:     interval * 2,
	}
	defer transport.CloseIdleConnections()
	source := gateway{
		url:    "http://127.0.0.1:" + strconv.Itoa(config.port) + "/connections",
		secret: os.Getenv("NEKO_LITE_SECRET"),
		client: &http.Client{
			Transport: transport, Timeout: timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	if err := writeBounded(config.runtime, state.view(time.Now(), "connecting", "", config.interval, 0, traffic{}), maxDashboardBytes, false); err != nil {
		return fmt.Errorf("write initial snapshot: %w", err)
	}

	if config.webListen != "" {
		if err := os.MkdirAll(filepath.Dir(config.webInfo), 0700); err != nil {
			log.Printf("Web UI: %v", err)
		} else {
			stop, err := startWeb(config, state.details, source)
			if err != nil {
				log.Printf("Web UI: %v", err)
			} else {
				defer stop()
			}
		}
	}

	lastSave := time.Now()
	dirty := false
	save := func() {
		if config.history == "" || !dirty {
			return
		}
		historyErr := writeBounded(config.history, historyFile{config.port, state.history}, maxHistoryBytes, true)
		detailErr := state.details.save(config.history+".details.gz", config.port)
		if historyErr != nil {
			log.Printf("save history: %v", historyErr)
		}
		if detailErr != nil {
			log.Printf("save detail history: %v", detailErr)
		}
		dirty = historyErr != nil || detailErr != nil
		lastSave = time.Now()
	}
	defer save()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		started := time.Now()
		snapshot, err := source.collect(ctx)
		if ctx.Err() != nil {
			return nil
		}
		now := time.Now()
		status, message := "ready", ""
		var rate traffic
		var changed bool
		if err == nil {
			rate, changed = state.record(snapshot, now)
		} else {
			status, message = "error", err.Error()
			changed = state.clearExpired(now)
		}
		healthChanged := state.details.recordHealth(now, now.Sub(started), message)
		dirty = dirty || changed || healthChanged
		if now.Sub(lastSave) >= saveInterval {
			save()
		}
		if err := writeBounded(config.runtime, state.view(now, status, message, config.interval, snapshot.active, rate), maxDashboardBytes, false); err != nil {
			return fmt.Errorf("write snapshot: %w", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func loadHistory(config settings, state *stats, now time.Time) error {
	file, err := os.Open(config.history)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	encoded, err := io.ReadAll(io.LimitReader(file, maxHistoryBytes+1))
	if err != nil {
		return err
	}
	if len(encoded) > maxHistoryBytes {
		return errors.New("file exceeds the history limit")
	}
	var saved historyFile
	if err := json.Unmarshal(encoded, &saved); err != nil {
		return err
	}
	if saved.Port != config.port {
		return nil
	}
	if len(saved.Buckets) > historyCount {
		return errors.New("too many history buckets")
	}
	for i, item := range saved.Buckets {
		if item.At%bucketSeconds != 0 || (i > 0 && item.At <= saved.Buckets[i-1].At) {
			return errors.New("invalid history bucket order")
		}
	}
	state.history = saved.Buckets
	state.clearExpired(now)
	return nil
}

func writeBounded(path string, value any, limit int, durable bool) error {
	var content bytes.Buffer
	encoder := json.NewEncoder(&content)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	if content.Len() > limit {
		return fmt.Errorf("snapshot of %d bytes exceeds the %d-byte limit", content.Len(), limit)
	}
	tmp := path + ".new"
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	_, err = content.WriteTo(file)
	if err == nil && durable {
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
