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
		start, startErr := strconv.ParseInt(r.URL.Query().Get("start"), 10, 64)
		end, endErr := strconv.ParseInt(r.URL.Query().Get("end"), 10, 64)
		now := time.Now().Unix()
		if startErr != nil || endErr != nil || end < start || start < 0 || end > now+300 || end-start > 25*3600 {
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
		result := p.details.query(max(start, now-24*3600), end)
		w.Header().Set("Vary", "Accept-Encoding")
		var encoded io.Writer = w
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			w.Header().Set("Content-Encoding", "gzip")
			out, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
			defer out.Close()
			encoded = out
		}
		writeDetailRows(encoded, `{"since":`+strconv.FormatInt(result.Since, 10)+
			`,"partial":`+strconv.FormatBool(result.Partial)+`,"rows":[`, "]}", result.Rows)
	case webPath + "api/health":
		json.NewEncoder(w).Encode(p.details.healthHistory())
	case webPath + "api/gateway/rules":
		p.gwRead(w, r, "/rules")
	case webPath + "api/gateway/proxies":
		p.gwRead(w, r, "/proxies")
	case webPath + "api/gateway/providers":
		p.gwRead(w, r, "/providers/proxies")
	}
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
