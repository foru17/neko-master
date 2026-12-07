# Device traffic trend contract

`GET /api/stats/devices/trend` returns:

```json
{
  "points": [{ "time": "2026-10-01T10:00:00", "upload": 3600, "download": 7200 }],
  "bucketMinutes": 60
}
```

`bucketMinutes` is the actual aggregation width, including SQLite retention fallback. It is present even when `points` is empty. Clients must use it for bytes/second conversion and keep it with the corresponding points when displaying cached results. `TrafficTrendSeries` in `packages/shared` defines this response; the overall trend API is unchanged in this PR.

Points use UTC minute keys. Both readers truncate request timestamps to minutes and include the start and end minute. Buckets use Unix-epoch alignment except daily buckets, which use the supplied fixed `tzOffsetMinutes`. This offset is not an IANA timezone and does not model historical DST changes.

SQLite reads retained minute facts for every requested bucket width. This preserves non-aligned range boundaries and local midnight at offsets such as UTC+05:30 and UTC+05:45. It may scan more rows than the previous hourly optimization for recent multi-day requests.

When a range starts before the configured minute retention boundary, SQLite reads hourly facts for the entire range. Sub-hour widths become 60 minutes; other widths are rounded up to a whole number of hours, capped at one day. Using one table avoids gaps or double counting at a partially cleaned retention-boundary hour.

Hourly facts cannot reconstruct partial hours or split an hour across local midnight. Such requests return HTTP 422 with code `DEVICE_TREND_PRECISION_UNAVAILABLE`, rather than silently widening the range or dropping boundary traffic. Supported historical requests start at minute `:00` and end at minute `:59` (inclusive); daily buckets also require a whole-hour UTC offset. The UI explains this limitation and offers retry. Common rolling ranges can therefore be unavailable once minute details expire; select a recent range or supported complete-hour range.

ClickHouse continues to use minute facts at the requested width. An empty ClickHouse series is a successful read, not a reason to fall back. In automatic mode a failed read can fall back to SQLite, including its effective width and precision restrictions; explicit ClickHouse/strict modes preserve their existing failure behavior.

This endpoint reads flushed data and does not merge backend-wide realtime deltas. No schema, index, retention, or write-path changes are needed.

Regression coverage includes SQLite aggregation after actual minute cleanup, configurable retention, non-aligned ranges, fractional-offset midnight boundaries, retention-boundary overlap, API error serialization, ClickHouse SQL/routing/failure contracts, client identity isolation, effective-width consumption, and rendered initial loading/empty/error states. ClickHouse tests mock the HTTP transport; they do not replace a live ClickHouse parity test.
