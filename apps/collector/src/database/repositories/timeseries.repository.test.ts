import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDatabase, createTestBackend } from '../../__tests__/helpers.js';
import type { StatsDatabase } from '../../modules/db/db.js';

describe('TimeseriesRepository daily trend buckets', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  const start = '2026-10-07T00:00:00Z';
  const end = '2026-10-10T00:00:00Z';

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
  });

  afterEach(() => {
    cleanup();
  });

  function writeTraffic(hour: string, upload = 10, download = 20, targetBackendId = backendId): void {
    db.batchUpdateTrafficStats(targetBackendId, [{
      domain: 'example.com',
      ip: '1.2.3.4',
      chain: 'DIRECT',
      chains: ['DIRECT'],
      rule: 'Match',
      rulePayload: '',
      upload,
      download,
      timestampMs: Date.parse(`${hour}Z`),
    }]);
  }

  function queryTrend(bucketMinutes = 1440, tzOffsetMinutes?: number) {
    return db.repos.timeseries.getTrafficTrendAggregated(
      backendId, 4320, bucketMinutes, start, end, tzOffsetMinutes,
    );
  }

  it.each([
    [480, '2026-10-08T16:00:00'],
    [330, '2026-10-08T18:30:00'],
    [-300, '2026-10-08T05:00:00'],
    [-210, '2026-10-08T03:30:00'],
  ])('returns the UTC start of the local day for offset %i', (offset, time) => {
    writeTraffic('2026-10-08T20:00:00');

    expect(queryTrend(1440, offset)).toEqual([{ time, upload: 10, download: 20 }]);
  });

  it('preserves the UTC bucket and serialized output when the offset is omitted or zero', () => {
    writeTraffic('2026-10-08T20:00:00');
    const expected = [{ time: '2026-10-08T00:00:00', upload: 10, download: 20 }];

    expect(queryTrend()).toEqual(expected);
    expect(JSON.stringify(queryTrend(1440, 0))).toBe(JSON.stringify(expected));
  });

  it('splits at local midnight, sums each day, and isolates backends', () => {
    writeTraffic('2026-10-08T15:00:00', 1, 2);
    writeTraffic('2026-10-08T16:00:00', 3, 4);
    writeTraffic('2026-10-08T20:00:00', 5, 6);
    const otherBackendId = createTestBackend(db, 'other-backend');
    writeTraffic('2026-10-08T20:00:00', 100, 200, otherBackendId);

    expect(queryTrend(1440, 480)).toEqual([
      { time: '2026-10-07T16:00:00', upload: 1, download: 2 },
      { time: '2026-10-08T16:00:00', upload: 8, download: 10 },
    ]);
  });

  it('uses daily boundaries for buckets larger than one day', () => {
    writeTraffic('2026-10-08T20:00:00');

    expect(queryTrend(2880, 480)).toEqual([
      { time: '2026-10-08T16:00:00', upload: 10, download: 20 },
    ]);
  });

  it.each([1, 5, 60, 120, 1439])('ignores offsets for %i-minute buckets', (bucketMinutes) => {
    writeTraffic('2026-10-08T20:00:00');
    const withoutOffset = queryTrend(bucketMinutes);

    expect(withoutOffset).toHaveLength(1);
    expect(JSON.stringify(queryTrend(bucketMinutes, 480))).toBe(JSON.stringify(withoutOffset));
    expect(JSON.stringify(queryTrend(bucketMinutes, -210))).toBe(JSON.stringify(withoutOffset));
  });
});

describe('TimeseriesRepository device traffic trend', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
  });

  afterEach(() => {
    cleanup();
  });

  function writeDeviceTraffic(
    timeKey: string,
    sourceIP: string,
    upload: number,
    download: number,
    targetBackendId = backendId,
  ): void {
    db.batchUpdateTrafficStats(targetBackendId, [{
      domain: 'example.com',
      ip: '1.2.3.4',
      chain: 'DIRECT',
      chains: ['DIRECT'],
      rule: 'Match',
      rulePayload: '',
      sourceIP,
      upload,
      download,
      timestampMs: Date.parse(`${timeKey}Z`),
    }]);
  }

  function minuteKeyNearNow(offsetMinutes: number): string {
    const d = new Date(Date.now() + offsetMinutes * 60 * 1000);
    return `${d.toISOString().slice(0, 16)}:00`;
  }

  it('aggregates minute buckets per source IP and isolates other devices/backends', () => {
    const m1 = minuteKeyNearNow(-10);
    const m2 = minuteKeyNearNow(-9);

    writeDeviceTraffic(m1, '10.0.0.1', 1, 2);
    writeDeviceTraffic(m1, '10.0.0.1', 3, 4);
    writeDeviceTraffic(m2, '10.0.0.2', 10, 20);
    const otherBackendId = createTestBackend(db, 'other-backend');
    writeDeviceTraffic(m1, '10.0.0.1', 100, 200, otherBackendId);

    const result = db.repos.timeseries.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 1440, 1, `${m1}Z`, `${m2}Z`,
    );

    expect(result).toEqual([{ time: m1, upload: 4, download: 6 }]);
  });

  it('returns empty for an unknown source IP and buckets daily sums correctly', () => {
    writeDeviceTraffic('2026-10-08T20:00:00', '10.0.0.1', 10, 20);
    writeDeviceTraffic('2026-10-08T21:00:00', '10.0.0.1', 1, 2);
    writeDeviceTraffic('2026-10-08T20:00:00', '10.0.0.9', 100, 200);

    const result = db.repos.timeseries.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 4320, 1440, '2026-10-08T00:00:00Z', '2026-10-09T00:00:00Z', 0,
    );
    const empty = db.repos.timeseries.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.7', 4320, 1440, '2026-10-08T00:00:00Z', '2026-10-09T00:00:00Z', 0,
    );

    expect(result).toEqual([{ time: '2026-10-08T00:00:00', upload: 11, download: 22 }]);
    expect(empty).toEqual([]);
  });
});
