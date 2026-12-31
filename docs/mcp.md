# Neko Master MCP server

Connect Claude Code or Codex CLI to the collector to inspect observed Surge and Clash routing and traffic. The tools are read-only and return JSON in MCP text content. Traffic sizes are in bytes.

## Endpoint and authentication

Use `POST /api/mcp` on the collector API, for example `http://127.0.0.1:3001/api/mcp`. If you connect through a reverse proxy, use the public URL that forwards this path to the collector.

The server uses stateless Streamable HTTP with JSON responses. Send `Accept: application/json, text/event-stream` and `Content-Type: application/json`. Use the negotiated `MCP-Protocol-Version` for subsequent requests. Standalone GET streams and DELETE session requests return 405. The endpoint is intended for CLI clients and rejects requests with a browser `Origin` header.

With collector access control enabled, send the Neko Master access token as `Authorization: Bearer <token>` on every request. The collector also accepts its existing `neko-session` cookie. Use the collector access token configured in Neko Master, distinct from the tokens configured for upstream gateways or agents. If access control is disabled, omit credentials. Use HTTPS for remote connections carrying a token.

## Claude Code

Set `NEKO_MASTER_TOKEN` in the environment that launches Claude Code and add this entry to the project's `.mcp.json`. Replace the URL with your collector endpoint.

```json
{
  "mcpServers": {
    "neko-master": {
      "type": "http",
      "url": "http://127.0.0.1:3001/api/mcp",
      "headers": {
        "Authorization": "Bearer ${NEKO_MASTER_TOKEN}"
      }
    }
  }
}
```

[Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

## Codex CLI

Set the same environment variable where Codex runs and add this table to `~/.codex/config.toml` or the project's `.codex/config.toml`.

```toml
[mcp_servers.neko-master]
url = "http://127.0.0.1:3001/api/mcp"
bearer_token_env_var = "NEKO_MASTER_TOKEN"
```

[Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

## Tools and parameters

All statistics tools accept an optional numeric `backendId`, which defaults to the active backend. They accept an inclusive `start` and `end` pair as ISO datetimes with a timezone, for example `2026-12-30T00:00:00+08:00`. Omit both for the collector's default range for that statistic. Showcase mode applies the same 24-hour range rules as the dashboard API.

Ranked tools accept an optional integer `limit` with a default of 15 and a maximum of 50. Values below 1 use the default. Results above 64 KiB return a tool error. Reduce the limit, narrow the search, or use a shorter time window.

| Tool | Additional parameters | Result |
| --- | --- | --- |
| `neko_list_backends` | None | Backend ID, name, gateway type, active flag, and health status. |
| `neko_traffic_summary` | None | Upload, download, total connections, and unique domain and IP counts. |
| `neko_top_rules` | `limit` | Rule hits by combined traffic, with `final_proxy`, upload, download, and connection counts. The collector can return a chain label in `final_proxy` for ranged queries. Use the next tool to see the proxy split. |
| `neko_rule_details` | Required `rule`, optional `limit` | Top domains, top IPs, and traffic at terminal proxies in the rule's chain flow. Use the exact rule name from `neko_top_rules`. |
| `neko_top_domains` | `search`, `limit` | Domain search and ranking by combined traffic, with rules, chains, and cached ASN/GeoIP for up to three associated IPs per domain. |
| `neko_top_ips` | `search`, `limit` | Search for IP or associated domain and rank by combined traffic. Includes chains and cached ASN/GeoIP. Rule evidence comes from the top ten associated domains in retained detail and can be incomplete for IP-only traffic or older ranges. |
| `neko_policy_chains` | `limit` | Chain or proxy traffic ranking and the backend-wide rule-to-proxy map. The requested time range applies to traffic totals. The map covers retained data, returns up to `limit` entries in rule order, and reports the total map size. |
| `neko_countries` | `limit` | Destination country distribution with upload, download, and connection counts. |
| `neko_trend` | `hours` | Hourly buckets in newest-first order. Returns up to 24 buckets by default, capped at 720. |
| `neko_devices` | `limit` | Client devices ranked by traffic and identified by source IP. |

For a multi-hop chain, the collector's `buildRuleName` groups traffic under the top-level policy group, the last hop in the stored chain. For example, `Tokyo > Asia > Streaming` is reported under `Streaming`. A single-hop chain may use the original rule type and payload, such as `DOMAIN-SUFFIX(example.com)`. Use the observed chain and rule details together when interpreting which gateway rules matched.

## Example prompts

- “Which backend is active, and which five rules moved the most data in the last 24 hours?”
- “For the Streaming policy group on backend 2, show the busiest domains and destination IPs yesterday and break down what went through each terminal proxy.”
- “Search for example.com in the top domains and IPs for the last six hours, and summarize the rules, policy chains and destination ASNs you find.”
- “Which source IPs used the most traffic overnight, and which hour had the highest download volume?”
