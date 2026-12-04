package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	webPath     = "/neko-lite/"
	webInfo     = "/var/run/neko-lite/web.json"
	webKey      = "/etc/neko-lite/web.key"
	cookieName  = "neko_lite_session"
	sessionTime = 12 * time.Hour
	ticketTime  = time.Minute
)

//go:embed web/*
var webAssets embed.FS

type webAddress struct {
	URL string `json:"url"`
}

type webPanel struct {
	key            []byte
	host           string
	snapshot       string
	details        *detailStore
	storage        *historyStorage
	gateway        gateway
	detailRequests chan struct{}

	mu   sync.Mutex
	used map[string]int64
}

func loadWebKey(path string) ([]byte, error) {
	key, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, err
		}
		var newKey [32]byte
		if _, err := rand.Read(newKey[:]); err != nil {
			return nil, err
		}
		if err := writeBounded(path, base64.RawURLEncoding.EncodeToString(newKey[:]), 64, true); err != nil {
			return nil, err
		}
		key, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, err
	}
	var encoded string
	if err := json.Unmarshal(key, &encoded); err != nil {
		return nil, err
	}
	decoded, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(decoded) != 32 {
		return nil, errors.New("invalid Web UI key")
	}
	return decoded, nil
}

func signToken(key []byte, purpose, payload string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(purpose + ":" + payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func newToken(key []byte, purpose string, expires time.Time) (string, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	payload := strconv.FormatInt(expires.Unix(), 10) + "." + base64.RawURLEncoding.EncodeToString(nonce[:])
	return payload + "." + signToken(key, purpose, payload), nil
}

func checkToken(key []byte, purpose, token string, now time.Time, lifetime time.Duration) (int64, bool) {
	if len(token) > 120 {
		return 0, false
	}
	expiration, remainder, found := strings.Cut(token, ".")
	if !found {
		return 0, false
	}
	nonce, signature, found := strings.Cut(remainder, ".")
	if !found || len(nonce) != 22 {
		return 0, false
	}
	exp, err := strconv.ParseInt(expiration, 10, 64)
	if err != nil || exp <= now.Unix() || exp > now.Add(lifetime).Unix() {
		return 0, false
	}
	expected := signToken(key, purpose, expiration+"."+nonce)
	return exp, hmac.Equal([]byte(signature), []byte(expected))
}

func issueTicket(output io.Writer) {
	info, err := os.ReadFile(webInfo)
	var address webAddress
	if err != nil || json.Unmarshal(info, &address) != nil || address.URL == "" {
		json.NewEncoder(output).Encode(map[string]string{"message": "unavailable"})
		return
	}
	key, err := loadWebKey(webKey)
	if err != nil {
		json.NewEncoder(output).Encode(map[string]string{"message": "unavailable"})
		return
	}
	ticket, err := newToken(key, "ticket", time.Now().Add(ticketTime))
	if err != nil {
		json.NewEncoder(output).Encode(map[string]string{"message": "unavailable"})
		return
	}
	json.NewEncoder(output).Encode(webAddress{URL: address.URL + "#ticket=" + ticket})
}

func (p *webPanel) spendTicket(token string, now time.Time) bool {
	exp, valid := checkToken(p.key, "ticket", token, now, ticketTime)
	if !valid {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for used, ends := range p.used {
		if ends <= now.Unix() {
			delete(p.used, used)
		}
	}
	if _, exists := p.used[token]; exists || len(p.used) >= 256 {
		return false
	}
	p.used[token] = exp
	return true
}

func (p *webPanel) signedIn(request *http.Request) bool {
	cookie, err := request.Cookie(cookieName)
	if err != nil {
		return false
	}
	_, valid := checkToken(p.key, "session", cookie.Value, time.Now(), sessionTime)
	return valid
}

func (p *webPanel) setCookie(w http.ResponseWriter, token string, age int) {
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: token, Path: webPath,
		MaxAge: age, HttpOnly: true, SameSite: http.SameSiteStrictMode,
	})
}

func (p *webPanel) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("Cache-Control", "no-store")
	if r.Host != p.host {
		http.Error(w, "无效的面板地址", http.StatusMisdirectedRequest)
		return
	}

	switch r.URL.Path {
	case webPath + "api/login", webPath + "api/logout":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			http.Error(w, "请求方式无效", http.StatusMethodNotAllowed)
			return
		}
		if r.Header.Get("Origin") != "http://"+p.host {
			http.Error(w, "请求来源无效", http.StatusForbidden)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/logout") {
			p.setCookie(w, "", -1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 128)
		body, err := io.ReadAll(r.Body)
		now := time.Now()
		if err != nil || !p.spendTicket(string(body), now) {
			http.Error(w, "登录凭证已失效", http.StatusUnauthorized)
			return
		}
		token, err := newToken(p.key, "session", now.Add(sessionTime))
		if err != nil {
			http.Error(w, "登录失败", http.StatusServiceUnavailable)
			return
		}
		p.setCookie(w, token, int(sessionTime/time.Second))
		w.WriteHeader(http.StatusNoContent)
	case webPath + "api/details", webPath + "api/health",
		webPath + "api/gateway/rules", webPath + "api/gateway/proxies", webPath + "api/gateway/providers":
		p.serveDetails(w, r)
	case webPath + "api/snapshot":
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			http.Error(w, "请求方式无效", http.StatusMethodNotAllowed)
			return
		}
		if !p.signedIn(r) {
			http.Error(w, "请先从 LuCI 打开面板", http.StatusUnauthorized)
			return
		}
		data, err := os.ReadFile(p.snapshot)
		if err != nil {
			http.Error(w, "采集器准备中", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	case "/", "/neko-lite":
		http.Redirect(w, r, webPath, http.StatusTemporaryRedirect)
	case webPath:
		if _, err := fs.Stat(webAssets, "web/original/index.html"); err == nil {
			http.ServeFileFS(w, r, webAssets, "web/original/index.html")
		} else {
			http.ServeFileFS(w, r, webAssets, "web/index.html")
		}
	case webPath + "dashboard.css", webPath + "dashboard.js":
		http.ServeFileFS(w, r, webAssets, "web/"+path.Base(r.URL.Path))
	default:
		if name, found := strings.CutPrefix(r.URL.Path, webPath+"original/"); found && fs.ValidPath(name) {
			if strings.HasPrefix(name, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			http.ServeFileFS(w, r, webAssets, "web/original/"+name)
			return
		}
		http.NotFound(w, r)
	}
}

func startWeb(config settings, details *detailStore, storage *historyStorage, source gateway) (func(), error) {
	host, port, err := net.SplitHostPort(config.webListen)
	ip := net.ParseIP(host)
	number, portErr := strconv.Atoi(port)
	if err != nil || ip.To4() == nil || (!ip.IsGlobalUnicast() && !ip.IsLoopback()) || portErr != nil || number < 1024 || number > 65535 {
		return nil, errors.New("Web UI requires a LAN IPv4 address and an unprivileged port")
	}
	key, err := loadWebKey(config.webKey)
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp4", config.webListen)
	if err != nil {
		return nil, err
	}
	p := &webPanel{key: key, host: listener.Addr().String(), snapshot: config.runtime, used: make(map[string]int64),
		details: details, storage: storage, gateway: source, detailRequests: make(chan struct{}, 2)}
	if err := writeBounded(config.webInfo, webAddress{URL: "http://" + p.host + webPath}, 256, false); err != nil {
		listener.Close()
		return nil, err
	}
	server := &http.Server{
		Handler:           http.HandlerFunc(p.serveHTTP),
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second,
		WriteTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8 << 10,
	}
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("Web UI: %v", err)
			os.Remove(config.webInfo)
		}
	}()
	return func() {
		server.Close()
		os.Remove(config.webInfo)
	}, nil
}
