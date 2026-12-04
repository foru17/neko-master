import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDatabase, createTestBackend } from '../../__tests__/helpers.js';
import { AuthService } from '../auth/auth.service.js';
import type { StatsDatabase } from '../db/db.js';
import { RealtimeStore } from '../realtime/realtime.store.js';
import { BackendService } from './backend.service.js';

describe('BackendService agent heartbeat health checks', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let service: BackendService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db, 'test-agent', 'agent://test-agent');
    db.setBackendListening(backendId, true);
    service = new BackendService(db, new RealtimeStore(), new AuthService(db));
  });

  afterEach(() => {
    service.stopHealthChecks();
    cleanup();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    { timeout: undefined, ageMs: 45_000, expected: 'healthy' },
    { timeout: '20000', ageMs: 45_000, expected: 'unhealthy' },
    { timeout: undefined, ageMs: 90_000, expected: 'healthy' },
    { timeout: undefined, ageMs: 90_001, expected: 'unhealthy' },
    { timeout: 'invalid', ageMs: 45_000, expected: 'healthy' },
    { timeout: '1000', ageMs: 15_000, expected: 'healthy' },
    { timeout: '1000', ageMs: 15_001, expected: 'unhealthy' },
  ])('reports $expected for a $ageMs ms old heartbeat with timeout=$timeout', ({ timeout, ageMs, expected }) => {
    vi.stubEnv('AGENT_HEARTBEAT_TIMEOUT_MS', timeout);
    db.upsertAgentHeartbeat({
      backendId,
      agentId: 'test-agent',
      lastSeen: new Date(Date.now() - ageMs).toISOString(),
    });

    service.startHealthChecks();

    expect(service.getHealthStatus(backendId)?.status).toBe(expected);
  });

  // Issue #58: an idle agent refreshes lastSeen only via its 30s heartbeat.
  // The backend list badge and the manual test must not use a shorter window.
  it('keeps an idle agent healthy in the backend list and manual test', async () => {
    db.upsertAgentHeartbeat({
      backendId,
      agentId: 'test-agent',
      lastSeen: new Date(Date.now() - 25_000).toISOString(),
    });

    const listed = service.getAllBackends().find((b) => b.id === backendId);
    expect(listed?.health?.status).toBe('healthy');

    const manual = await service.testExistingBackendConnection(backendId);
    expect(manual.success).toBe(true);
  });

  it('still honours an explicit AGENT_MANUAL_TEST_TIMEOUT_MS', async () => {
    vi.stubEnv('AGENT_MANUAL_TEST_TIMEOUT_MS', '8000');
    db.upsertAgentHeartbeat({
      backendId,
      agentId: 'test-agent',
      lastSeen: new Date(Date.now() - 25_000).toISOString(),
    });

    const manual = await service.testExistingBackendConnection(backendId);
    expect(manual.success).toBe(false);
  });
});

describe('BackendService backend URL validation', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let service: BackendService;

  beforeEach(() => {
    ({ db, cleanup } = createTestDatabase());
    service = new BackendService(db, new RealtimeStore(), new AuthService(db));
  });

  afterEach(() => {
    service.stopHealthChecks();
    cleanup();
  });

  it.each([
    'http://127.0.0.1:8123/?query=SELECT+1#',
    'http://127.0.0.1:9090/#x',
    'http://127.0.0.1:9090/?a=1',
    'http://127.0.0.1:9090/?',
    'http://127.0.0.1:9090/#',
  ])('rejects %s on create', (url) => {
    expect(() => service.createBackend({ name: 'x', url, token: '' })).toThrow();
  });

  it.each([
    'http://127.0.0.1:9090',
    'ws://127.0.0.1:9090/connections',
    'https://gw.example.com/clash/',
    'agent://home',
    'ws://user:pass@127.0.0.1:9090/connections',
  ])('accepts %s', (url) => {
    expect(() => service.createBackend({ name: url, url, token: '' })).not.toThrow();
  });

  it('does not probe a rejected URL in a connection test', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await service.testConnection({ url: 'http://127.0.0.1:8123/?query=SELECT+1#', token: '' });
    expect(result.success).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('BackendService ClickHouse clear', () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let service: BackendService;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T12:34:56.000Z'));
    vi.stubEnv('CH_ENABLED', '1');
    vi.stubEnv('CH_DATABASE', 'neko_master');
    vi.stubEnv('CH_BACKEND_CLEAR_RETRY_DELAY_MS', '30000');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(''));
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
    service = new BackendService(db, new RealtimeStore(), new AuthService(db));
  });

  afterEach(() => {
    service.stopHealthChecks();
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const sentQueries = () => fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams.get('query') ?? '');

  it('limits the delayed pass to rows up to the minute of the clear', async () => {
    await service.clearBackendData(backendId);
    const immediate = sentQueries().filter((q) => q.includes('DELETE WHERE'));
    expect(immediate.length).toBe(4);
    expect(immediate.every((q) => !q.includes('minute <='))).toBe(true);

    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);

    const delayed = sentQueries().filter((q) => q.includes('DELETE WHERE'));
    expect(delayed.length).toBe(4);
    expect(delayed.every((q) => q.includes(`backend_id = ${backendId} AND minute <= toDateTime('2026-12-04 12:34:00')`))).toBe(true);
  });
});
