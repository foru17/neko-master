// Adapted from Neko Master's Mihomo probe (MIT, copyright 2025 foru17).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	maxGatewayBytes = 8 << 20
	maxTrackedFlows = 4096
)

type traffic struct {
	Up   uint64 `json:"up"`
	Down uint64 `json:"down"`
}

func (t traffic) add(other traffic) traffic {
	return traffic{t.Up + other.Up, t.Down + other.Down}
}

func (t traffic) delta(previous traffic) traffic {
	if t.Up < previous.Up || t.Down < previous.Down {
		return t
	}
	return traffic{t.Up - previous.Up, t.Down - previous.Down}
}

func (t traffic) volume() uint64 { return t.Up + t.Down }

type connection struct {
	ID          string   `json:"id"`
	Start       string   `json:"start"`
	Upload      uint64   `json:"upload"`
	Download    uint64   `json:"download"`
	Rule        string   `json:"rule"`
	RulePayload string   `json:"rulePayload"`
	Chains      []string `json:"chains"`
	Metadata    struct {
		Host             string   `json:"host"`
		SniffHost        string   `json:"sniffHost"`
		DestinationIP    string   `json:"destinationIP"`
		DestinationGeoIP []string `json:"destinationGeoIP"`
		SourceIP         string   `json:"sourceIP"`
	} `json:"metadata"`
}

type sample struct {
	total       traffic
	active      int
	connections []connection
}

type gateway struct {
	client *http.Client
	url    string
	secret string
}

func (g gateway) collect(ctx context.Context) (sample, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.url, nil)
	if err != nil {
		return sample{}, errors.New("invalid_controller")
	}
	req.Header.Set("Accept", "application/json")
	if g.secret != "" {
		req.Header.Set("Authorization", "Bearer "+g.secret)
	}
	response, err := g.client.Do(req)
	if err != nil {
		return sample{}, errors.New("controller_unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return sample{}, fmt.Errorf("http_%d", response.StatusCode)
	}
	body := &io.LimitedReader{R: response.Body, N: maxGatewayBytes + 1}
	current, err := decodeSample(body)
	if body.N == 0 {
		return sample{}, errors.New("response_too_large")
	}
	if err != nil {
		return sample{}, errors.New("invalid_response")
	}
	return current, nil
}

func decodeSample(body io.Reader) (sample, error) {
	var current sample
	var up, down *uint64
	decoder := json.NewDecoder(body)
	open, err := decoder.Token()
	if err != nil || open != json.Delim('{') {
		return current, errors.New("expected an object")
	}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return sample{}, err
		}
		switch key {
		case "uploadTotal":
			err = decoder.Decode(&up)
		case "downloadTotal":
			err = decoder.Decode(&down)
		case "connections":
			err = decodeConnections(decoder, &current)
		default:
			var ignored json.RawMessage
			err = decoder.Decode(&ignored)
		}
		if err != nil {
			return sample{}, err
		}
	}
	end, err := decoder.Token()
	if err != nil || end != json.Delim('}') || up == nil || down == nil {
		return sample{}, errors.New("missing traffic counters")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return sample{}, errors.New("unexpected trailing data")
	}
	current.total = traffic{*up, *down}
	return current, nil
}

func decodeConnections(decoder *json.Decoder, current *sample) error {
	open, err := decoder.Token()
	if err == nil && open == nil {
		return nil
	}
	if err != nil || open != json.Delim('[') {
		return errors.New("expected a connection array")
	}
	for decoder.More() {
		if current.active >= maxTrackedFlows {
			var ignored json.RawMessage
			if err := decoder.Decode(&ignored); err != nil {
				return err
			}
		} else {
			var flow connection
			if err := decoder.Decode(&flow); err != nil {
				return err
			}
			flow.ID = strings.TrimSpace(flow.ID)
			if flow.ID != "" && len(flow.ID) <= 128 {
				current.connections = append(current.connections, flow)
			}
		}
		current.active++
	}
	_, err = decoder.Token()
	return err
}

func (c connection) startedAfter(previous time.Time) bool {
	start, err := time.Parse(time.RFC3339Nano, c.Start)
	return err == nil && !start.Before(previous)
}

func (c connection) labels(geo *countryLookup) [rankKinds]string {
	host := strings.TrimSpace(c.Metadata.Host)
	if host == "" {
		host = strings.TrimSpace(c.Metadata.SniffHost)
	}
	if host == "" {
		host = c.Metadata.DestinationIP
	}
	var policy string
	for _, chain := range c.Chains {
		if trimmed := strings.TrimSpace(chain); trimmed != "" {
			policy = trimmed
		}
	}
	rule := strings.TrimSpace(c.Rule)
	if payload := strings.TrimSpace(c.RulePayload); payload != "" {
		if rule != "" {
			rule += " · "
		}
		rule += payload
	}
	return [rankKinds]string{strings.ToLower(host), c.Metadata.DestinationIP, c.Metadata.SourceIP, policy, rule, geo.identify(c.Metadata.DestinationIP, c.Metadata.DestinationGeoIP)}
}
