package main

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func (p *webPanel) serveDetails(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !p.signedIn(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case webPath + "api/details":
		now := time.Now().Unix()
		start, end, ok := p.readRange(r, now)
		if !ok {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		select {
		case p.detailRequests <- struct{}{}:
			defer func() { <-p.detailRequests }()
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		result := p.trafficDetails(start, end, now)
		w.Header().Set("Vary", "Accept-Encoding")
		var encoded io.Writer = w
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			w.Header().Set("Content-Encoding", "gzip")
			out, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
			defer out.Close()
			encoded = out
		}
		head := struct {
			Since              int64    `json:"since"`
			Partial            bool     `json:"partial"`
			History            []bucket `json:"history,omitempty"`
			HistoryBefore      int64    `json:"historyBefore,omitempty"`
			ArchiveUnavailable bool     `json:"archiveUnavailable,omitempty"`
		}{result.Since, result.Partial, result.History, result.HistoryBefore, result.ArchiveUnavailable}
		header, _ := json.Marshal(head)
		writeDetailRows(encoded, string(header[:len(header)-1])+`,"rows":[`, "]}", result.Rows)
	case webPath + "api/health":
		points := p.details.healthHistory()
		now := time.Now().Unix()
		start, end := now-daySeconds, now
		if r.URL.Query().Has("start") {
			var ok bool
			start, end, ok = p.readRange(r, now)
			if !ok {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		pivot := p.archiveBoundary(start, now)
		if p.storage != nil {
			_, points, _ = p.storage.queryRecent(p.details, max(start, max(pivot, now-daySeconds)), end)
		}
		if pivot > 0 {
			if history, err := p.storage.query(start, min(end, pivot-1)); err == nil {
				points = append(append([]healthPoint{}, history.Health...), points...)
			}
		}
		json.NewEncoder(w).Encode(points)
	case webPath + "api/gateway/rules":
		p.gwRead(w, r, "/rules")
	case webPath + "api/gateway/proxies":
		p.gwRead(w, r, "/proxies")
	case webPath + "api/gateway/providers":
		p.gwRead(w, r, "/providers/proxies")
	}
}

func (p *webPanel) readRange(r *http.Request, now int64) (start, end int64, ok bool) {
	start, startErr := strconv.ParseInt(r.URL.Query().Get("start"), 10, 64)
	end, endErr := strconv.ParseInt(r.URL.Query().Get("end"), 10, 64)
	days := 1
	if p.storage != nil {
		days = p.storage.days
	}
	ok = startErr == nil && endErr == nil && end >= start && start >= 0 &&
		end <= now+300 && end-start <= int64(days)*daySeconds+hourSeconds
	return max(start, now-int64(days)*daySeconds-60), end, ok
}

func (p *webPanel) archiveBoundary(start, now int64) int64 {
	if p.storage == nil || p.storage.days <= 1 || start >= now-daySeconds-60 {
		return 0
	}
	// The first full recent hour is shared as a boundary by the trend and details.
	return fileTime(now-daySeconds+bucketSeconds) + hourSeconds
}

func (p *webPanel) trafficDetails(start, end, now int64) detailsResponse {
	pivot := p.archiveBoundary(start, now)
	if pivot == 0 {
		return p.recentDetails(max(start, now-daySeconds), end)
	}
	archive, err := p.storage.query(start, min(end, pivot-1))
	if err != nil {
		recent := p.recentDetails(max(start, now-daySeconds), end)
		recent.ArchiveUnavailable = true
		return recent
	}
	if len(archive.Traffic) == 0 {
		return p.recentDetails(max(start, now-daySeconds), end)
	}
	recent := p.recentDetails(max(start, pivot), end)
	rows := make(map[detailKey]detailRow)
	mergeRows(rows, recent.Rows)
	capped := mergeRows(rows, archive.Details.Rows)
	recent.Rows = recent.Rows[:0]
	for _, row := range rows {
		recent.Rows = append(recent.Rows, row)
	}
	if archive.Details.Since != 0 && (recent.Since == 0 || archive.Details.Since < recent.Since) {
		recent.Since = archive.Details.Since
	}
	recent.Partial = recent.Partial || archive.Details.Partial || capped
	recent.History = archive.Traffic
	recent.HistoryBefore = pivot
	return recent
}

func (p *webPanel) recentDetails(start, end int64) detailsResponse {
	if p.storage == nil {
		return p.details.query(start, end)
	}
	result, _, _ := p.storage.queryRecent(p.details, start, end)
	return result
}

func (p *webPanel) gwRead(w http.ResponseWriter, r *http.Request, resource string) {
	g := p.gateway
	target := strings.TrimSuffix(g.url, "/connections") + resource
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	req.Header.Set("Accept", "application/json")
	if g.secret != "" {
		req.Header.Set("Authorization", "Bearer "+g.secret)
	}
	res, err := g.client.Do(req)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	const limit = 2 << 20
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(raw) > limit || !json.Valid(raw) {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	w.Write(raw)
}
