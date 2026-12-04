package main

import (
	"net"
	"strings"

	"github.com/oschwald/maxminddb-golang"
)

type countryLookup struct {
	db    *maxminddb.Reader
	cache map[string]string
}

func openCountryLookup() *countryLookup {
	lookup := &countryLookup{cache: make(map[string]string)}
	for _, path := range []string{"/etc/openclash/Country.mmdb", "/etc/mihomo/Country.mmdb", "/usr/share/mihomo/Country.mmdb"} {
		if reader, err := maxminddb.Open(path); err == nil {
			lookup.db = reader
			break
		}
	}
	return lookup
}

func (l *countryLookup) close() {
	if l.db != nil {
		l.db.Close()
	}
}

func countryCode(raw string) string {
	code := strings.ToUpper(strings.TrimSpace(raw))
	if len(code) == 2 && code[0] >= 'A' && code[0] <= 'Z' && code[1] >= 'A' && code[1] <= 'Z' {
		return code
	}
	return ""
}

func (l *countryLookup) identify(address string, reported []string) string {
	for _, item := range reported {
		if code := countryCode(item); code != "" {
			return code
		}
	}
	if l == nil || address == "" {
		return ""
	}
	if code, found := l.cache[address]; found {
		return code
	}
	ip := net.ParseIP(address)
	if ip == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return ""
	}

	var code string
	if l.db != nil {
		var location struct {
			Country struct {
				ISOCode string `maxminddb:"iso_code"`
			} `maxminddb:"country"`
			ISOCode     string `maxminddb:"iso_code"`
			CountryCode string `maxminddb:"country_code"`
		}
		if err := l.db.Lookup(ip, &location); err == nil {
			for _, candidate := range []string{location.Country.ISOCode, location.CountryCode, location.ISOCode} {
				if code = countryCode(candidate); code != "" {
					break
				}
			}
		}
	}
	if len(l.cache) < maxTrackedFlows && len(address) <= 64 {
		l.cache[address] = code
	}
	return code
}
