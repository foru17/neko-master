package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestWebUIProtectsTrafficData(t *testing.T) {
	path := filepath.Join(t.TempDir(), "snapshot.json")
	if err := os.WriteFile(path, []byte(`{"status":"ready"}`), 0600); err != nil {
		t.Fatal(err)
	}
	host := "192.0.2.1:3088"
	p := webPanel{
		key: bytes.Repeat([]byte{42}, 32), host: host, snapshot: path, used: make(map[string]int64),
		details: &detailStore{}, detailRequests: make(chan struct{}, 1),
	}
	request := func(method, host, path, origin, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://"+host+webPath+path, bytes.NewBufferString(body))
		r.Header.Set("Origin", origin)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		p.serveHTTP(w, r)
		return w
	}
	check := func(got *httptest.ResponseRecorder, code int) {
		t.Helper()
		if got.Code != code {
			t.Errorf("got status %d, want %d", got.Code, code)
		}
	}
	check(request("GET", host, "api/snapshot", "", "", nil), 401)
	for _, resource := range []string{"details", "health", "gateway/rules", "gateway/proxies", "gateway/providers"} {
		check(request("GET", host, "api/"+resource, "", "", nil), 401)
	}
	check(request("GET", "unrelated.example", "", "", "", nil), 421)
	check(request("GET", host, "", "", "", nil), 200)
	ticket, err := newToken(p.key, "ticket", time.Now().Add(ticketTime))
	if err != nil {
		t.Fatal(err)
	}
	check(request("POST", host, "api/login", "http://unrelated.example", ticket, nil), 403)
	origin := "http://" + host
	result := request("POST", host, "api/login", origin, ticket, nil)
	check(result, 204)
	check(request("POST", host, "api/login", origin, ticket, nil), 401)
	cookies := result.Result().Cookies()
	if len(cookies) != 1 || cookies[0].SameSite != http.SameSiteStrictMode || !cookies[0].HttpOnly || cookies[0].Path != webPath {
		t.Fatal("missing scoped session cookie")
	}
	snapshot := request("GET", host, "api/snapshot", "", "", cookies[0])
	check(snapshot, 200)
	if snapshot.Body.String() != `{"status":"ready"}` {
		t.Fatal("authenticated snapshot did not match")
	}
	now := time.Now().Unix()
	rangePath := "api/details?start=" + strconv.FormatInt(now-1800, 10) + "&end=" + strconv.FormatInt(now, 10)
	details := request("GET", host, rangePath, "", "", cookies[0])
	check(details, 200)
	if details.Body.String() != `{"since":0,"partial":false,"rows":[]}` {
		t.Fatal("authenticated detail response did not match")
	}
	check(request("POST", host, rangePath, "", "", cookies[0]), 405)
	check(request("GET", host, "api/details?start=invalid", "", "", cookies[0]), 400)
	expired, err := newToken(p.key, "ticket", time.Now().Add(-time.Second))
	if err != nil {
		t.Fatal(err)
	}
	check(request("POST", host, "api/login", origin, expired, nil), 401)
	check(request("POST", host, "api/login", origin, cookies[0].Value, nil), 401)
}
