import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestBackend, createTestDatabase } from '../../__tests__/helpers.js';
import type { StatsDatabase } from '../db/db.js';
import type { StatsService } from '../stats/stats.service.js';
import { AuthService } from '../auth/auth.service.js';
import { StatsWebSocketServer } from './websocket.server.js';

type Range = { start?: string; end?: string };

interface Internals {
  applyShowcaseWindow(range: Range): Range;
  clients: Map<unknown, { authToken: string | null }>;
}

function fakeClient(server: StatsWebSocketServer, authToken: string | null) {
  const ws = { close: vi.fn() };
  (server as unknown as Internals).clients.set(ws, { authToken });
  return ws;
}

describe('StatsWebSocketServer showcase window', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let server: Internals;
  const now = new Date('2026-12-04T12:00:30.000Z');
  const dayAgo = '2026-12-03T12:00:00.000Z';

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    createTestBackend(db);
    server = new StatsWebSocketServer(0, db, {} as StatsService) as unknown as Internals;
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    cleanup();
  });

  it('leaves ranges untouched outside showcase mode', () => {
    const range = { start: '2020-01-01T00:00:00.000Z', end: '2020-01-02T00:00:00.000Z' };
    expect(server.applyShowcaseWindow(range)).toBe(range);
    expect(server.applyShowcaseWindow({})).toEqual({});
  });

  it('clamps an old start to the last 24 hours', () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    const end = '2026-12-04T11:00:00.000Z';
    expect(server.applyShowcaseWindow({ start: '2000-01-01T00:00:00.000Z', end })).toEqual({ start: dayAgo, end });
  });

  it('turns an open range into the last 24 hours that still includes realtime data', () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    const result = server.applyShowcaseWindow({});
    expect(result.start).toBe(dayAgo);
    expect(new Date(result.end!).getTime()).toBeGreaterThan(now.getTime());
  });

  it('replaces a range that ends before the window', () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    expect(server.applyShowcaseWindow({
      start: '2026-11-01T00:00:00.000Z',
      end: '2026-11-02T00:00:00.000Z',
    })).toEqual({ start: dayAgo, end: '2026-12-04T12:00:00.000Z' });
  });

  it('returns the same window within a minute so cache keys stay stable', () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    const first = server.applyShowcaseWindow({});
    vi.setSystemTime(new Date('2026-12-04T12:00:59.000Z'));
    expect(server.applyShowcaseWindow({})).toEqual(first);
  });

  it('keeps a range already inside the window', () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    const range = { start: '2026-12-04T10:00:00.000Z', end: '2026-12-04T11:00:00.000Z' };
    expect(server.applyShowcaseWindow(range)).toEqual(range);
  });
});

describe('StatsWebSocketServer auth changes', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let server: StatsWebSocketServer;
  let auth: AuthService;

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    createTestBackend(db);
    server = new StatsWebSocketServer(0, db, {} as StatsService);
    auth = new AuthService(db);
  });

  afterEach(() => {
    cleanup();
  });

  it('closes clients without a token once auth is enabled', async () => {
    const anonymous = fakeClient(server, null);
    await auth.enableAuth('first123');

    expect(await server.revalidateClients()).toBe(1);
    expect(anonymous.close).toHaveBeenCalledWith(4001, 'Authentication required');
  });

  it('closes clients holding the old token after rotation and keeps the rest', async () => {
    await auth.enableAuth('first123');
    const stale = fakeClient(server, 'first123');
    const fresh = fakeClient(server, 'second456');
    await auth.updateToken('second456');

    expect(await server.revalidateClients()).toBe(1);
    expect(stale.close).toHaveBeenCalledWith(4003, 'Invalid token');
    expect(fresh.close).not.toHaveBeenCalled();
    expect((server as unknown as Internals).clients.size).toBe(1);
  });

  it('drops stale connections when the token is rotated through the auth service', async () => {
    await auth.enableAuth('first123');
    const stale = fakeClient(server, 'first123');
    server.start();
    try {
      await auth.updateToken('second456');
      await vi.waitFor(() => expect(stale.close).toHaveBeenCalledWith(4003, 'Invalid token'));
    } finally {
      server.stop();
    }
  });

  it('does nothing while auth is off', async () => {
    const client = fakeClient(server, null);
    expect(await server.revalidateClients()).toBe(0);
    expect(client.close).not.toHaveBeenCalled();
  });
});
