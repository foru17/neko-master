import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setMinuteRetentionDays } from '../../shared/utils/fact-table-routing.js';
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

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-10T12:30:00Z'));
    setMinuteRetentionDays(7);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setMinuteRetentionDays(7);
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

    expect(result).toEqual({ points: [{ time: m1, upload: 4, download: 6 }], bucketMinutes: 1 });
  });

  it.each([1, 5, 60, 1440])('keeps a non-aligned retained range exact for %i-minute buckets', (bucket) => {
    for (const [time, value] of [['10:29', 100], ['10:30', 1], ['11:15', 2], ['11:16', 200]] as const) {
      writeDeviceTraffic(`2026-10-08T${time}:00`, '10.0.0.1', value, value);
    }
    const result = db.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 60, bucket, '2026-10-08T10:30:00Z', '2026-10-08T11:15:00Z',
    );
    expect(result.bucketMinutes).toBe(bucket);
    expect(result.points.reduce((sum, point) => sum + point.upload, 0)).toBe(3);
  });

  it.each([[330, '18:30'], [345, '18:15'], [-210, '03:30']])('splits local midnight precisely for offset %i', (offset, midnight) => {
    const boundary = Date.parse(`2026-10-08T${midnight}:00Z`);
    writeDeviceTraffic(new Date(boundary - 60_000).toISOString().slice(0, 19), '10.0.0.1', 1, 2);
    writeDeviceTraffic(new Date(boundary).toISOString().slice(0, 19), '10.0.0.1', 3, 4);
    const result = db.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 1440, 1440, '2026-10-08T00:00:00Z', '2026-10-08T23:59:00Z', Number(offset),
    );
    expect(result.points).toEqual([
      { time: new Date(boundary - 86400_000).toISOString().slice(0, 19), upload: 1, download: 2 },
      { time: new Date(boundary).toISOString().slice(0, 19), upload: 3, download: 4 },
    ]);
  });

  it('returns the effective hour width after actual minute cleanup, including empty results', () => {
    writeDeviceTraffic('2026-10-01T10:30:00', '10.0.0.1', 3600, 7200);
    db.repos.config.deleteOldMinuteStats('2026-10-03T12:30:00Z');
    for (const sourceIP of ['10.0.0.1', 'unknown']) {
      const result = db.getDeviceTrafficTrendAggregated(
        backendId, sourceIP, 60, 1, '2026-10-01T10:00:00Z', '2026-10-01T10:59:00Z',
      );
      expect(result.bucketMinutes).toBe(60);
      expect(result.points).toEqual(sourceIP === 'unknown' ? [] : [
        { time: '2026-10-01T10:00:00', upload: 3600, download: 7200 },
      ]);
      if (result.points.length) expect(result.points[0].upload / (result.bucketMinutes * 60)).toBe(1);
    }
  });

  it('reports rounded historical widths and supports whole-hour local days', () => {
    writeDeviceTraffic('2026-10-01T16:30:00', '10.0.0.1', 1, 2);
    db.repos.config.deleteOldMinuteStats('2026-10-03T12:30:00Z');
    expect(db.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 1440, 90, '2026-10-01T00:00:00Z', '2026-10-01T23:59:00Z',
    )).toEqual({ points: [{ time: '2026-10-01T16:00:00', upload: 1, download: 2 }], bucketMinutes: 120 });
    expect(db.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 1440, 1440, '2026-10-01T00:00:00Z', '2026-10-01T23:59:00Z', 480,
    )).toEqual({ points: [{ time: '2026-10-01T16:00:00', upload: 1, download: 2 }], bucketMinutes: 1440 });
  });

  it('rejects unrepresentable old boundaries and fractional-offset daily buckets', () => {
    for (const [start, end, bucket, offset] of [
      ['2026-10-01T10:30:00Z', '2026-10-01T11:15:00Z', 1, 0],
      ['2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', 60, 0],
      ['2026-10-01T00:00:00Z', '2026-10-01T23:59:00Z', 1440, 330],
      ['2026-10-01T00:00:00Z', '2026-10-01T23:59:00Z', 1440, 345],
    ] as const) {
      expect(() => db.getDeviceTrafficTrendAggregated(backendId, '10.0.0.1', 60, bucket, start, end, offset))
        .toThrow('Minute details have expired');
    }
  });

  it('does not lose or double count the retention boundary hour', () => {
    writeDeviceTraffic('2026-10-03T12:15:00', '10.0.0.1', 1, 2);
    writeDeviceTraffic('2026-10-03T12:45:00', '10.0.0.1', 3, 4);
    db.repos.config.deleteOldMinuteStats('2026-10-03T12:30:00Z');
    expect(db.getDeviceTrafficTrendAggregated(
      backendId, '10.0.0.1', 60, 1, '2026-10-03T12:00:00Z', '2026-10-03T12:59:00Z',
    )).toEqual({ points: [{ time: '2026-10-03T12:00:00', upload: 4, download: 6 }], bucketMinutes: 60 });
  });

  it('honors configurable minute retention', () => {
    setMinuteRetentionDays(1);
    expect(db.getDeviceTrafficTrendAggregated(
      backendId, 'unknown', 60, 5, '2026-10-08T10:00:00Z', '2026-10-08T10:59:00Z',
    )).toEqual({ points: [], bucketMinutes: 60 });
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

    expect(result).toEqual({ points: [{ time: '2026-10-08T00:00:00', upload: 11, download: 22 }], bucketMinutes: 1440 });
    expect(empty).toEqual({ points: [], bucketMinutes: 1440 });
  });
});
