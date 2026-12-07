/**
 * Timeseries Repository
 *
 * Handles time-based traffic queries: hourly stats, today traffic,
 * traffic in range, traffic trend and aggregated trend.
 */
import { isBeforeMinuteRetention, shouldUseHourlyTables } from '../../shared/utils/fact-table-routing.js';
import type Database from 'better-sqlite3';
import type { HourlyStats, TrafficTrendPoint, TrafficTrendSeries } from '@neko-master/shared';
import { BaseRepository } from './base.repository.js';

export class TimeseriesRepository extends BaseRepository {
  constructor(db: Database.Database) {
    super(db);
  }

  getHourlyStats(backendId: number, hours = 24, start?: string, end?: string): HourlyStats[] {
    const range = this.parseMinuteRange(start, end);
    if (range) {
      // hourly_stats is maintained in real-time — query it directly
      const startHour = this.toHourKey(new Date(start!));
      const endHour = this.toHourKey(new Date(end!));
      const stmt = this.db.prepare(`
        SELECT hour, upload, download, connections
        FROM hourly_stats
        WHERE backend_id = ? AND hour >= ? AND hour <= ?
        ORDER BY hour DESC
        LIMIT ?
      `);
      return stmt.all(backendId, startHour, endHour, hours) as HourlyStats[];
    }

    const stmt = this.db.prepare(`
      SELECT hour, upload, download, connections
      FROM hourly_stats
      WHERE backend_id = ?
      ORDER BY hour DESC
      LIMIT ?
    `);
    return stmt.all(backendId, hours) as HourlyStats[];
  }

  getTodayTraffic(backendId: number): { upload: number; download: number } {
    const today = new Date().toISOString().split('T')[0];
    const stmt = this.db.prepare(`
      SELECT COALESCE(SUM(upload), 0) as upload, COALESCE(SUM(download), 0) as download
      FROM hourly_stats
      WHERE backend_id = ? AND hour >= ?
    `);
    return stmt.get(backendId, today) as { upload: number; download: number };
  }

  getTrafficInRange(backendId: number, start?: string, end?: string): { upload: number; download: number } {
    const range = this.parseMinuteRange(start, end);
    if (!range) {
      return this.getTodayTraffic(backendId);
    }

    const startDate = new Date(start!);
    const endDate = new Date(end!);

    if (shouldUseHourlyTables(startDate.getTime(), endDate.getTime())) {
      const stmt = this.db.prepare(`
        SELECT
          COALESCE(SUM(upload), 0) as upload,
          COALESCE(SUM(download), 0) as download
        FROM hourly_stats
        WHERE backend_id = ? AND hour >= ? AND hour <= ?
      `);
      return stmt.get(backendId, this.toHourKey(startDate), this.toHourKey(endDate)) as { upload: number; download: number };
    }

    const stmt = this.db.prepare(`
      SELECT
        COALESCE(SUM(upload), 0) as upload,
        COALESCE(SUM(download), 0) as download
      FROM minute_stats
      WHERE backend_id = ? AND minute >= ? AND minute <= ?
    `);
    return stmt.get(backendId, range.startMinute, range.endMinute) as { upload: number; download: number };
  }

  getTrafficTrend(
    backendId: number,
    minutes = 30,
    start?: string,
    end?: string,
  ): Array<{ time: string; upload: number; download: number }> {
    const range = this.parseMinuteRange(start, end);
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    const cutoffStr = cutoff.toISOString().slice(0, 16) + ':00';
    const startStr = range?.startMinute || cutoffStr;
    const endStr = range?.endMinute || this.toMinuteKey(new Date());

    if (shouldUseHourlyTables(this.minuteKeyToDate(startStr).getTime(), this.minuteKeyToDate(endStr).getTime())) {
      const stmt = this.db.prepare(`
        SELECT hour as time, upload, download
        FROM hourly_stats
        WHERE backend_id = ? AND hour >= ? AND hour <= ?
        ORDER BY hour ASC
      `);
      return stmt.all(
        backendId,
        this.toHourKey(this.minuteKeyToDate(startStr)),
        this.toHourKey(this.minuteKeyToDate(endStr)),
      ) as Array<{ time: string; upload: number; download: number }>;
    }

    const stmt = this.db.prepare(`
      SELECT minute as time, upload, download
      FROM minute_stats
      WHERE backend_id = ? AND minute >= ? AND minute <= ?
      ORDER BY minute ASC
    `);
    return stmt.all(backendId, startStr, endStr) as Array<{ time: string; upload: number; download: number }>;
  }

  private resolveTrendStartMinute(minutes: number, start?: string, end?: string): string {
    const range = this.parseMinuteRange(start, end);
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    return range?.startMinute || cutoff.toISOString().slice(0, 16) + ':00';
  }

  /**
   * Bucket size the aggregated trend will actually use. Minute rows older than
   * the retention window are gone, so a sub-hour bucket whose start is past the
   * minute retention is read from hourly rows. Long ranges with small buckets
   * that start inside the retention still read minute_stats on purpose.
   */
  resolveTrendBucketMinutes(minutes: number, bucketMinutes: number, start?: string, end?: string): number {
    const startMinute = this.resolveTrendStartMinute(minutes, start, end);
    if (bucketMinutes < 60 && isBeforeMinuteRetention(this.minuteKeyToDate(startMinute).getTime())) {
      return 60;
    }
    return bucketMinutes;
  }

  getTrafficTrendAggregated(
    backendId: number,
    minutes = 30,
    bucketMinutes = 1,
    start?: string,
    end?: string,
    tzOffsetMinutes = 0,
  ): Array<{ time: string; upload: number; download: number }> {
    const range = this.parseMinuteRange(start, end);
    const startMinute = this.resolveTrendStartMinute(minutes, start, end);
    const endMinute = range?.endMinute || this.toMinuteKey(new Date());

    bucketMinutes = this.resolveTrendBucketMinutes(minutes, bucketMinutes, start, end);

    // For bucketMinutes >= 60, use hourly_stats (60x fewer rows for 7-day queries)
    if (bucketMinutes >= 60) {
      const startHour = this.toHourKey(this.minuteKeyToDate(startMinute));
      const endHour = this.toHourKey(this.minuteKeyToDate(endMinute));

      if (bucketMinutes >= 1440) {
        if (tzOffsetMinutes !== 0) {
          // Shift to the caller's local day, truncate, then return its UTC start.
          const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', hour, @offset, 'start of day', @reverseOffset)`;
          const stmt = this.db.prepare(`
            SELECT
              ${bucketExpr} as time,
              SUM(upload) as upload,
              SUM(download) as download
            FROM hourly_stats
            WHERE backend_id = @backendId AND hour >= @startHour AND hour <= @endHour
            GROUP BY ${bucketExpr}
            ORDER BY time ASC
          `);
          return stmt.all({
            backendId,
            startHour,
            endHour,
            offset: `${tzOffsetMinutes} minutes`,
            reverseOffset: `${-tzOffsetMinutes} minutes`,
          }) as Array<{ time: string; upload: number; download: number }>;
        }

        // Daily bucket: group by date
        const stmt = this.db.prepare(`
          SELECT
            substr(hour, 1, 10) || 'T00:00:00' as time,
            SUM(upload) as upload,
            SUM(download) as download
          FROM hourly_stats
          WHERE backend_id = ? AND hour >= ? AND hour <= ?
          GROUP BY substr(hour, 1, 10)
          ORDER BY time ASC
        `);
        return stmt.all(backendId, startHour, endHour) as Array<{ time: string; upload: number; download: number }>;
      }

      if (bucketMinutes === 60) {
        // Hourly bucket: hourly_stats rows are already hourly
        const stmt = this.db.prepare(`
          SELECT hour as time, upload, download
          FROM hourly_stats
          WHERE backend_id = ? AND hour >= ? AND hour <= ?
          ORDER BY time ASC
        `);
        return stmt.all(backendId, startHour, endHour) as Array<{ time: string; upload: number; download: number }>;
      }

      // Other multiples of 60 (120, 180, etc.): bucket from hourly_stats
      const bucketSeconds = bucketMinutes * 60;
      const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', datetime((strftime('%s', datetime(hour)) / ${bucketSeconds}) * ${bucketSeconds}, 'unixepoch'))`;
      const stmt = this.db.prepare(`
        SELECT
          ${bucketExpr} as time,
          SUM(upload) as upload,
          SUM(download) as download
        FROM hourly_stats
        WHERE backend_id = ? AND hour >= ? AND hour <= ?
        GROUP BY ${bucketExpr}
        ORDER BY time ASC
      `);
      return stmt.all(backendId, startHour, endHour) as Array<{ time: string; upload: number; download: number }>;
    }

    // bucketMinutes < 60: use minute_stats
    if (bucketMinutes <= 1) {
      const stmt = this.db.prepare(`
        SELECT minute as time, upload, download
        FROM minute_stats
        WHERE backend_id = ? AND minute >= ? AND minute <= ?
        ORDER BY minute ASC
      `);
      return stmt.all(backendId, startMinute, endMinute) as Array<{ time: string; upload: number; download: number }>;
    }

    const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', datetime((strftime('%s', datetime(minute)) / ${bucketMinutes * 60}) * ${bucketMinutes * 60}, 'unixepoch'))`;
    const stmt = this.db.prepare(`
      SELECT
        ${bucketExpr} as time,
        SUM(upload) as upload,
        SUM(download) as download
      FROM minute_stats
      WHERE backend_id = ? AND minute >= ? AND minute <= ?
      GROUP BY ${bucketExpr}
      ORDER BY time ASC
    `);
    return stmt.all(backendId, startMinute, endMinute) as Array<{ time: string; upload: number; download: number }>;
  }

  /**
   * Per-device (source IP) traffic trend, bucketed by time.
   * Reads the fact tables (minute_dim_stats / hourly_dim_stats) so the
   * `source_ip` dimension is available, unlike the backend-wide trend which
   * reads minute_stats / hourly_stats.
   */
  getDeviceTrafficTrendAggregated(
    backendId: number,
    sourceIP: string,
    minutes = 30,
    bucketMinutes = 1,
    start?: string,
    end?: string,
    tzOffsetMinutes = 0,
  ): TrafficTrendSeries {
    bucketMinutes = Math.max(1, Math.min(1440, Math.floor(bucketMinutes)));
    if (!sourceIP) return { points: [], bucketMinutes };
    const series = (points: TrafficTrendPoint[]): TrafficTrendSeries => ({ points, bucketMinutes });

    const range = this.parseMinuteRange(start, end);
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    const cutoffStr = cutoff.toISOString().slice(0, 16) + ':00';
    const startMinute = range?.startMinute || cutoffStr;
    const endMinute = range?.endMinute || this.toMinuteKey(new Date());

    const usesHourlyRows = isBeforeMinuteRetention(this.minuteKeyToDate(startMinute).getTime());
    if (usesHourlyRows) {
      bucketMinutes = Math.min(1440, Math.ceil(Math.max(60, bucketMinutes) / 60) * 60);
      // This endpoint includes the end minute. Hourly facts can answer it
      // exactly only when the window covers full hours (xx:00 through xx:59).
      // Never widen the window or invent a split of an expired minute row.
      if (startMinute.slice(14, 16) !== '00' || endMinute.slice(14, 16) !== '59' ||
          (bucketMinutes >= 1440 && tzOffsetMinutes % 60 !== 0)) {
        throw new DeviceTrendPrecisionError();
      }
    }

    // Use minute facts for all retained ranges, even daily buckets: this keeps
    // non-aligned windows and fractional-offset local midnights exact.
    if (usesHourlyRows) {
      const startHour = this.toHourKey(this.minuteKeyToDate(startMinute));
      const endHour = this.toHourKey(this.minuteKeyToDate(endMinute));

      if (bucketMinutes >= 1440) {
        if (tzOffsetMinutes !== 0) {
          // Shift to the caller's local day, truncate, then return its UTC start.
          const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', hour, @offset, 'start of day', @reverseOffset)`;
          const stmt = this.db.prepare(`
            SELECT
              ${bucketExpr} as time,
              SUM(upload) as upload,
              SUM(download) as download
            FROM hourly_dim_stats
            WHERE backend_id = @backendId AND source_ip = @sourceIP AND hour >= @startHour AND hour <= @endHour
            GROUP BY ${bucketExpr}
            ORDER BY time ASC
          `);
          return series(stmt.all({
            backendId,
            sourceIP,
            startHour,
            endHour,
            offset: `${tzOffsetMinutes} minutes`,
            reverseOffset: `${-tzOffsetMinutes} minutes`,
          }) as TrafficTrendPoint[]);
        }

        // Daily bucket: group by date.
        const stmt = this.db.prepare(`
          SELECT
            substr(hour, 1, 10) || 'T00:00:00' as time,
            SUM(upload) as upload,
            SUM(download) as download
          FROM hourly_dim_stats
          WHERE backend_id = ? AND source_ip = ? AND hour >= ? AND hour <= ?
          GROUP BY substr(hour, 1, 10)
          ORDER BY time ASC
        `);
        return series(stmt.all(backendId, sourceIP, startHour, endHour) as TrafficTrendPoint[]);
      }

      if (bucketMinutes === 60) {
        // Hourly bucket: hourly_dim_stats rows are already hourly.
        const stmt = this.db.prepare(`
          SELECT hour as time, SUM(upload) as upload, SUM(download) as download
          FROM hourly_dim_stats
          WHERE backend_id = ? AND source_ip = ? AND hour >= ? AND hour <= ?
          GROUP BY hour
          ORDER BY time ASC
        `);
        return series(stmt.all(backendId, sourceIP, startHour, endHour) as TrafficTrendPoint[]);
      }

      // Other multiples of 60 (120, 180, etc.): bucket from hourly_dim_stats.
      const bucketSeconds = bucketMinutes * 60;
      const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', datetime((strftime('%s', datetime(hour)) / ${bucketSeconds}) * ${bucketSeconds}, 'unixepoch'))`;
      const stmt = this.db.prepare(`
        SELECT
          ${bucketExpr} as time,
          SUM(upload) as upload,
          SUM(download) as download
        FROM hourly_dim_stats
        WHERE backend_id = ? AND source_ip = ? AND hour >= ? AND hour <= ?
        GROUP BY ${bucketExpr}
        ORDER BY time ASC
      `);
      return series(stmt.all(backendId, sourceIP, startHour, endHour) as TrafficTrendPoint[]);
    }

    if (bucketMinutes >= 1440) {
      const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', minute, @offset, 'start of day', @reverseOffset)`;
      const stmt = this.db.prepare(`
        SELECT ${bucketExpr} as time, SUM(upload) as upload, SUM(download) as download
        FROM minute_dim_stats
        WHERE backend_id = @backendId AND source_ip = @sourceIP AND minute >= @startMinute AND minute <= @endMinute
        GROUP BY ${bucketExpr}
        ORDER BY time ASC
      `);
      return series(stmt.all({
        backendId, sourceIP, startMinute, endMinute,
        offset: `${tzOffsetMinutes} minutes`, reverseOffset: `${-tzOffsetMinutes} minutes`,
      }) as TrafficTrendPoint[]);
    }

    // Retained minute facts can be grouped into any requested sub-day bucket.
    if (bucketMinutes <= 1) {
      const stmt = this.db.prepare(`
        SELECT minute as time, SUM(upload) as upload, SUM(download) as download
        FROM minute_dim_stats
        WHERE backend_id = ? AND source_ip = ? AND minute >= ? AND minute <= ?
        GROUP BY minute
        ORDER BY minute ASC
      `);
      return series(stmt.all(backendId, sourceIP, startMinute, endMinute) as TrafficTrendPoint[]);
    }

    const bucketExpr = `strftime('%Y-%m-%dT%H:%M:00', datetime((strftime('%s', datetime(minute)) / ${bucketMinutes * 60}) * ${bucketMinutes * 60}, 'unixepoch'))`;
    const stmt = this.db.prepare(`
      SELECT
        ${bucketExpr} as time,
        SUM(upload) as upload,
        SUM(download) as download
      FROM minute_dim_stats
      WHERE backend_id = ? AND source_ip = ? AND minute >= ? AND minute <= ?
      GROUP BY ${bucketExpr}
      ORDER BY time ASC
    `);
    return series(stmt.all(backendId, sourceIP, startMinute, endMinute) as TrafficTrendPoint[]);
  }
}

/** Minute details have expired and hourly facts cannot answer this range exactly. */
export class DeviceTrendPrecisionError extends Error {
  readonly statusCode = 422;
  readonly code = 'DEVICE_TREND_PRECISION_UNAVAILABLE';

  constructor() {
    super('Minute details have expired. Use full hours (start at :00, end at :59); local-day buckets also require a whole-hour UTC offset.');
    this.name = 'DeviceTrendPrecisionError';
  }
}
