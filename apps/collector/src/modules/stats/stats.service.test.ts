import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDatabase, createTestBackend } from '../../__tests__/helpers.js';
import { StatsService } from './stats.service.js';
import { realtimeStore } from '../realtime/realtime.store.js';
import type { StatsDatabase } from '../db/db.js';
import { ClickHouseReader } from '../clickhouse/clickhouse.reader.js';

describe('StatsService', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let service: StatsService;

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
    service = new StatsService(db, realtimeStore);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    realtimeStore.clearBackend(backendId);
    cleanup();
  });

  function seedTraffic() {
    db.batchUpdateTrafficStats(backendId, [
      {
        domain: 'google.com',
        ip: '142.250.80.46',
        chain: 'ProxyUS',
        chains: ['ProxyUS', 'GeoIP'],
        rule: 'DOMAIN-SUFFIX',
        rulePayload: 'google.com',
        upload: 500,
        download: 3000,
        sourceIP: '192.168.1.10',
        timestampMs: Date.now(),
      },
      {
        domain: 'github.com',
        ip: '140.82.121.3',
        chain: 'ProxyUS',
        chains: ['ProxyUS', 'GeoIP'],
        rule: 'DOMAIN-SUFFIX',
        rulePayload: 'github.com',
        upload: 200,
        download: 1500,
        sourceIP: '192.168.1.10',
        timestampMs: Date.now(),
      },
      {
        domain: 'baidu.com',
        ip: '39.156.66.10',
        chain: 'DIRECT',
        chains: ['DIRECT'],
        rule: 'Match',
        rulePayload: '',
        upload: 100,
        download: 800,
        sourceIP: '192.168.1.20',
        timestampMs: Date.now(),
      },
    ]);
  }

  describe('device trend routing', () => {
    const range = { active: true, start: '2026-01-01T10:00:00Z', end: '2026-01-01T10:59:00Z' };

    it('preserves ClickHouse bucket metadata and treats empty points as success', async () => {
      vi.spyOn(ClickHouseReader.prototype, 'shouldUseForRange').mockReturnValue(true);
      const read = vi.spyOn(ClickHouseReader.prototype, 'getDeviceTrafficTrendAggregated');
      const sqlite = vi.spyOn(db, 'getDeviceTrafficTrendAggregated');
      for (const points of [[], [{ time: '2026-01-01T10:00:00', upload: 1, download: 2 }]]) {
        read.mockResolvedValue({ points, bucketMinutes: 5 });
        expect(await service.getDeviceTrafficTrendAggregatedWithRouting(backendId, '10.0.0.1', range, 60, 5))
          .toEqual({ points, bucketMinutes: 5 });
      }
      expect(sqlite).not.toHaveBeenCalled();
    });

    it('returns SQLite effective metadata when ClickHouse fails', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-10T12:00:00Z'));
      vi.spyOn(ClickHouseReader.prototype, 'shouldUseForRange').mockReturnValue(true);
      vi.spyOn(ClickHouseReader.prototype, 'getDeviceTrafficTrendAggregated').mockResolvedValue(null);
      expect(await service.getDeviceTrafficTrendAggregatedWithRouting(backendId, '10.0.0.1', range, 60, 1))
        .toEqual({ points: [], bucketMinutes: 60 });
    });

    it('preserves the timezone dimension in the device cache', () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-10T12:00:00Z'));
      db.batchUpdateTrafficStats(backendId, [{
        domain: 'example.com', ip: '1.2.3.4', chain: 'DIRECT', chains: ['DIRECT'],
        rule: 'Match', rulePayload: '', sourceIP: '10.0.0.1', upload: 1, download: 2,
        timestampMs: Date.parse('2026-10-08T18:45:00Z'),
      }]);
      const recent = { active: true, start: '2026-10-08T00:00:00Z', end: '2026-10-08T23:59:00Z' };
      expect(service.getDeviceTrafficTrendAggregated(backendId, '10.0.0.1', recent, 1440, 1440, 0).points[0].time)
        .toBe('2026-10-08T00:00:00');
      expect(service.getDeviceTrafficTrendAggregated(backendId, '10.0.0.1', recent, 1440, 1440, 330).points[0].time)
        .toBe('2026-10-08T18:30:00');
    });
  });

  describe('resolveBackendId', () => {
    it('should return active backend when no ID specified', () => {
      const id = service.resolveBackendId();
      expect(id).toBe(backendId);
    });

    it('should parse string backend ID', () => {
      const id = service.resolveBackendId(String(backendId));
      expect(id).toBe(backendId);
    });

    it('should return null for invalid ID', () => {
      expect(service.resolveBackendId('abc')).toBeNull();
    });
  });

  describe('getSummary', () => {
    it('should return correct totals', () => {
      seedTraffic();

      const result = service.getSummary(backendId, { active: false });
      expect(result.totalUpload).toBe(800);
      expect(result.totalDownload).toBe(5300);
      expect(result.totalDomains).toBe(3);
      expect(result.totalIPs).toBe(3);
      expect(result.backend.id).toBe(backendId);
    });

    it('should return empty summary for non-existent backend', () => {
      expect(() => service.getSummary(99999, { active: false })).toThrow('Backend not found');
    });
  });

  describe('getDomainStatsPaginated', () => {
    it('should return paginated results', () => {
      seedTraffic();

      const result = service.getDomainStatsPaginated(backendId, { active: false }, {
        offset: 0,
        limit: 2,
        sortBy: 'totalDownload',
        sortOrder: 'desc',
      });

      expect(result.data.length).toBeLessThanOrEqual(2);
      expect(result.total).toBe(3);
      // Should be sorted by download desc
      if (result.data.length >= 2) {
        expect(result.data[0].totalDownload).toBeGreaterThanOrEqual(result.data[1].totalDownload);
      }
    });

    it('should support search', () => {
      seedTraffic();

      const result = service.getDomainStatsPaginated(backendId, { active: false }, {
        offset: 0,
        limit: 10,
        search: 'google',
      });

      expect(result.data.length).toBe(1);
      expect(result.data[0].domain).toBe('google.com');
    });
  });

  describe('getProxyStats', () => {
    it('should return proxy stats grouped by chain', () => {
      seedTraffic();

      const proxies = service.getProxyStats(backendId, { active: false });
      expect(proxies.length).toBeGreaterThanOrEqual(1);
      const proxyNames = proxies.map(p => p.chain);
      expect(proxyNames).toContain('DIRECT');
    });
  });

  describe('getDeviceStats', () => {
    it('should return device stats with source IPs', () => {
      seedTraffic();

      const devices = service.getDeviceStats(backendId, { active: false }, 10);
      expect(devices.length).toBe(2);
      const ips = devices.map(d => d.sourceIP).sort();
      expect(ips).toEqual(['192.168.1.10', '192.168.1.20']);
    });
  });

  describe('getAllRuleChainFlows', () => {
    it('should handle node names containing "|" in chain flow links', () => {
      db.batchUpdateTrafficStats(backendId, [
        {
          domain: 'video.example.com',
          ip: '203.0.113.10',
          chain: 'JP-Sakura|IEPL',
          chains: ['JP-Sakura|IEPL', 'Manual|Select', 'YouTube|Media'],
          rule: 'RULE-SET',
          rulePayload: 'YouTube',
          upload: 123,
          download: 456,
          sourceIP: '192.168.1.88',
          timestampMs: Date.now(),
        },
      ]);

      const result = service.getAllRuleChainFlows(backendId, { active: false });

      expect(result.nodes.some((node: { name: string }) => node.name === 'YouTube|Media')).toBe(true);
      expect(result.links.length).toBeGreaterThan(0);
      for (const link of result.links) {
        expect(result.nodes[link.source]).toBeDefined();
        expect(result.nodes[link.target]).toBeDefined();
      }
      expect(result.rulePaths['YouTube|Media']).toBeDefined();
      expect(result.rulePaths['YouTube|Media'].linkIndices.length).toBeGreaterThan(0);
    });
  });

  describe('shouldIncludeRealtime', () => {
    it('should return true when no time range is active', () => {
      expect(service.shouldIncludeRealtime({ active: false })).toBe(true);
    });

    it('should return true when end is close to now', () => {
      const now = new Date();
      expect(service.shouldIncludeRealtime({
        active: true,
        start: new Date(now.getTime() - 3600000).toISOString(),
        end: now.toISOString(),
      })).toBe(true);
    });

    it('should return false when end is far in the past', () => {
      expect(service.shouldIncludeRealtime({
        active: true,
        start: '2020-01-01T00:00:00Z',
        end: '2020-01-02T00:00:00Z',
      })).toBe(false);
    });
  });

  describe('daily trend timezone routing', () => {
    it.each(['sqlite', 'clickhouse', 'unrouted'] as const)(
      'merges persisted and realtime data in the same local day through %s',
      async (source) => {
        const nowMs = Date.parse('2026-10-09T12:00:00Z');
        vi.spyOn(Date, 'now').mockReturnValue(nowMs);
        vi.spyOn(ClickHouseReader.prototype, 'shouldUseForRange')
          .mockReturnValue(source === 'clickhouse');
        const chTrend = vi.spyOn(ClickHouseReader.prototype, 'getTrafficTrendAggregated')
          .mockResolvedValue([{ time: '2026-10-08T16:00:00', upload: 3, download: 4 }]);
        db.batchUpdateTrafficStats(backendId, [{
          domain: 'example.com',
          ip: '203.0.113.1',
          chain: 'DIRECT',
          chains: ['DIRECT'],
          rule: 'Match',
          rulePayload: '',
          upload: 3,
          download: 4,
          timestampMs: Date.parse('2026-10-08T19:00:00Z'),
        }]);
        realtimeStore.minuteByBackend.set(backendId, new Map([
          ['2026-10-08T20:00:00', { upload: 5, download: 6, lastUpdated: nowMs }],
        ]));
        const range = { active: true, start: '2026-10-08T00:00:00Z', end: '2026-10-09T12:00:00Z' };

        const result = source === 'unrouted'
          ? service.getTrafficTrendAggregated(backendId, range, 1440, 1440, 480)
          : await service.getTrafficTrendAggregatedWithRouting(backendId, range, 1440, 1440, 480);

        expect(result).toEqual([{ time: '2026-10-08T16:00:00', upload: 8, download: 10 }]);
        if (source === 'clickhouse') {
          expect(chTrend).toHaveBeenCalledWith(backendId, 1440, range.start, range.end, 480);
        } else {
          expect(chTrend).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe('strict mode routing', () => {
    it('should use clickhouse for aggregated trend when range is inactive', async () => {
      const prevStrict = process.env.CH_STRICT_STATS;
      process.env.CH_STRICT_STATS = '1';

      try {
        const strictService = new StatsService(db, realtimeStore) as any;
        strictService.clickHouseReader = {
          shouldUse: () => true,
          shouldUseForRange: () => true,
          getTrafficTrendAggregated: async (
            _backendId: number,
            _bucketMinutes: number,
            start: string,
            end: string,
          ) => ([
            { time: start, upload: 1, download: 2 },
            { time: end, upload: 3, download: 4 },
          ]),
        };

        const result = await strictService.getTrafficTrendAggregatedWithRouting(
          backendId,
          { active: false },
          30,
          1,
        );

        expect(result.length).toBeGreaterThan(0);
      } finally {
        if (prevStrict === undefined) {
          delete process.env.CH_STRICT_STATS;
        } else {
          process.env.CH_STRICT_STATS = prevStrict;
        }
      }
    });
  });

  describe('summary routing consistency', () => {
    it('should fallback the whole summary response to sqlite when clickhouse results are partial', async () => {
      seedTraffic();

      const now = Date.now();
      const partialService = new StatsService(db, realtimeStore) as any;
      partialService.clickHouseReader = {
        shouldUseForRange: () => true,
        getSummary: async () => ({
          totalConnections: 999999,
          totalUpload: 999999,
          totalDownload: 999999,
          uniqueDomains: 999999,
          uniqueIPs: 999999,
        }),
        getTopDomainsLight: async () => null,
        getTopIPsLight: async () => [],
        getProxyStats: async () => [],
        getRuleStats: async () => [],
        getHourlyStats: async () => [],
        getTrafficInRange: async () => ({ upload: 999999, download: 999999 }),
      };

      const result = await partialService.getSummaryWithRouting(backendId, {
        active: true,
        start: new Date(now - 60_000).toISOString(),
        end: new Date(now + 60_000).toISOString(),
      });

      expect(result.totalUpload).toBe(800);
      expect(result.totalDownload).toBe(5300);
      expect(result.totalDomains).toBe(3);
      expect(result.totalIPs).toBe(3);
    });
  });

  describe('populateGeoIPs with ClickHouse routing', () => {
    it('should correctly populate geoIP data when routing results through ClickHouse', async () => {
      // Seed geoip cache in SQLite
      db.saveIPGeolocation('142.250.80.46', {
        country: 'US',
        country_name: 'United States',
        city: 'Mountain View',
        asn: 'AS15169',
        as_name: 'Google LLC',
        as_domain: 'google.com',
        continent: 'NA',
        continent_name: 'North America',
      });

      const now = Date.now();
      const chService = new StatsService(db, realtimeStore) as any;
      chService.clickHouseReader = {
        shouldUse: () => true,
        shouldUseForRange: () => true,
        getGroupedIPs: async () => ([
          {
            ip: '142.250.80.46',
            domains: ['google.com'],
            totalUpload: 500,
            totalDownload: 3000,
            totalConnections: 1,
            lastSeen: new Date(now).toISOString(),
            chains: ['ProxyUS'],
            // ClickHouse does not return geoIP or asn
          }
        ]),
      };

      const result = await chService.getRuleIPsWithRouting(
        backendId,
        'DOMAIN-SUFFIX',
        { active: true, start: new Date(now - 60000).toISOString(), end: new Date(now + 60000).toISOString() },
        10
      );

      expect(result.length).toBe(1);
      expect(result[0].ip).toBe('142.250.80.46');
      expect(result[0].geoIP).toBeDefined();
      expect(result[0].geoIP.countryCode).toBe('US');
      expect(result[0].geoIP.countryName).toBe('United States');
      expect(result[0].asn).toBe('AS15169');
    });
  });
});

describe('StatsService trend bucket past the minute retention', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let service: StatsService;

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
    service = new StatsService(db, realtimeStore);
  });

  afterEach(() => {
    realtimeStore.clearBackend(backendId);
    cleanup();
  });

  function writeAt(ms: number, upload: number, download: number) {
    db.batchUpdateTrafficStats(backendId, [{
      domain: 'example.com', ip: '1.2.3.4', chain: 'DIRECT', chains: ['DIRECT'],
      rule: 'Match', rulePayload: '', upload, download, timestampMs: ms,
    }]);
  }

  it('reports the hourly bucket it actually used for an old short window', async () => {
    const hourMs = 60 * 60 * 1000;
    const oldHour = Math.floor((Date.now() - 10 * 24 * hourMs) / hourMs) * hourMs;
    writeAt(oldHour + 5 * 60 * 1000, 600, 1200);
    const timeRange = {
      start: new Date(oldHour).toISOString(),
      end: new Date(oldHour + hourMs - 60 * 1000).toISOString(),
      active: true,
    };

    const points = await service.getTrafficTrendAggregatedWithRouting(backendId, timeRange, 60, 1);

    expect(points.length).toBe(1);
    expect(points[0].bucketMinutes).toBe(60);
    expect(points[0].upload).toBe(600);
  });

  it('leaves recent windows unmarked', async () => {
    writeAt(Date.now() - 5 * 60 * 1000, 10, 20);
    const timeRange = {
      start: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      end: new Date().toISOString(),
      active: true,
    };

    const points = await service.getTrafficTrendAggregatedWithRouting(backendId, timeRange, 30, 1);

    expect(points.length).toBeGreaterThan(0);
    expect(points.every((point) => point.bucketMinutes === undefined)).toBe(true);
  });
});
