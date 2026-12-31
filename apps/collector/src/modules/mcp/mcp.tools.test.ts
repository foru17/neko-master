import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestBackend, createTestDatabase } from '../../__tests__/helpers.js';
import { createApp } from '../app/app.js';
import type { StatsDatabase, TrafficUpdate } from '../db/db.js';
import { RealtimeStore } from '../realtime/realtime.store.js';

const protocolVersion = '2025-11-25';
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion, capabilities: {}, clientInfo: { name: 'collector-test', version: '1' } },
};
const rpcHeaders = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': protocolVersion,
};

describe('Read-only MCP tools', () => {
  let app: FastifyInstance;
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let timestampMs: number;

  beforeEach(async () => {
    vi.stubEnv('FORCE_ACCESS_CONTROL_OFF', 'false');
    vi.stubEnv('SHOWCASE_SITE_MODE', 'false');
    ({ db, cleanup } = createTestDatabase());
    backendId = createTestBackend(db);
    timestampMs = Date.now() - 120_000;
    app = await createApp({ port: 0, db, realtimeStore: new RealtimeStore(), autoListen: false });
  });

  afterEach(async () => {
    await app?.close();
    cleanup?.();
    vi.unstubAllEnvs();
  });

  function post(payload: object, headers: Record<string, string> = {}) {
    return app.inject({
      method: 'POST', url: '/api/mcp', headers: { ...rpcHeaders, ...headers }, payload,
    });
  }

  async function callTool(name: string, args: object = {}): Promise<{ data: unknown; isError?: boolean }> {
    const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
    expect(response.statusCode).toBe(200);
    const { result } = response.json<{ result: CallToolResult }>();
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('Expected MCP text content');
    return { data: JSON.parse(content.text) as unknown, isError: result.isError };
  }

  function traffic(overrides: Partial<TrafficUpdate> = {}): TrafficUpdate {
    return {
      domain: 'example.test', ip: '192.0.2.10', chain: 'Tokyo',
      chains: ['Tokyo', 'Asia', 'Streaming'], rule: 'DOMAIN-SUFFIX', rulePayload: 'example.test',
      upload: 100, download: 250, connections: 2, sourceIP: '198.51.100.10',
      timestampMs, ...overrides,
    };
  }

  it('uses the app authentication hook for initialization and discovery', async () => {
    const token = randomUUID();
    await app.authService.enableAuth(token);
    expect((await post(initialize)).statusCode).toBe(401);
    expect((await post(initialize, { authorization: 'Bearer wrong-token' })).statusCode).toBe(401);

    const auth = { authorization: `Bearer ${token}` };
    const response = await post(initialize, auth);
    expect(response.statusCode).toBe(200);
    expect(response.headers['mcp-session-id']).toBeUndefined();
    expect(response.json()).toMatchObject({ result: { serverInfo: { name: 'neko-master' } } });
    expect((await post(initialize, { cookie: `neko-session=${token}` })).statusCode).toBe(200);
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, auth)).statusCode).toBe(202);

    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    expect((await post(list)).statusCode).toBe(401);
    const discovery = await post(list, auth);
    expect(discovery.statusCode).toBe(200);
    const { result } = discovery.json<{ result: { tools: Array<{ name: string; annotations: object }> } }>();
    expect(result.tools.map(({ name }) => name)).toEqual([
      'neko_list_backends', 'neko_traffic_summary', 'neko_top_rules', 'neko_rule_details',
      'neko_top_domains', 'neko_top_ips', 'neko_policy_chains', 'neko_countries', 'neko_trend', 'neko_devices',
    ]);
    expect(result.tools.every(({ annotations }) => 'readOnlyHint' in annotations && annotations.readOnlyHint)).toBe(true);
  });

  it('rejects browser origins and standalone streams', async () => {
    expect((await post(initialize, { origin: 'https://example.test' })).statusCode).toBe(403);
    const response = await app.inject({ method: 'GET', url: '/api/mcp', headers: rpcHeaders });
    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe('POST');
  });

  it('lists backend identity and health without backend secrets', async () => {
    expect(await callTool('neko_list_backends')).toEqual({
      data: [{ id: backendId, name: 'test-backend', type: 'clash', active: true, health: 'unknown' }],
      isError: undefined,
    });
  });

  it('filters summary by time, defaults to the active backend and accepts an explicit backend', async () => {
    const otherId = createTestBackend(db, 'other-backend');
    db.setActiveBackend(backendId);
    db.batchUpdateTrafficStats(backendId, [traffic(), traffic({ timestampMs: timestampMs - 3_600_000 })]);
    db.batchUpdateTrafficStats(otherId, [traffic({ download: 900, connections: 1 })]);
    const range = {
      start: new Date(timestampMs - 30_000).toISOString(),
      end: new Date(timestampMs + 30_000).toISOString(),
    };
    expect((await callTool('neko_traffic_summary', range)).data).toEqual({
      backendId, totalUpload: 100, totalDownload: 250, totalConnections: 2, totalDomains: 1, totalIPs: 1,
    });
    expect((await callTool('neko_traffic_summary', { ...range, backendId: otherId })).data)
      .toMatchObject({ backendId: otherId, totalDownload: 900, totalConnections: 1 });
    expect(await callTool('neko_traffic_summary', { start: range.start })).toEqual({
      isError: true, data: { error: 'Both start and end must be provided together' },
    });
    expect(await callTool('neko_traffic_summary', { start: range.end, end: range.start })).toEqual({
      isError: true, data: { error: 'start must be less than or equal to end' },
    });
  });

  it('applies the REST showcase time window', async () => {
    vi.stubEnv('SHOWCASE_SITE_MODE', 'true');
    db.batchUpdateTrafficStats(backendId, [traffic(), traffic({ timestampMs: timestampMs - 48 * 3_600_000 })]);
    expect((await callTool('neko_traffic_summary')).data).toMatchObject({ totalDownload: 250 });
  });

  it('reports the top-level policy group as the rule and drills down to terminal proxies', async () => {
    db.batchUpdateTrafficStats(backendId, [
      traffic(),
      traffic({ chains: ['Seoul', 'Asia', 'Streaming'], download: 70, connections: 1 }),
      traffic({ chains: ['DIRECT'], domain: 'direct.test', download: 1, upload: 1 }),
    ]);
    expect((await callTool('neko_top_rules', { limit: 1 })).data).toEqual([
      expect.objectContaining({ rule: 'Streaming', totalUpload: 200, totalDownload: 320, totalConnections: 3,
        final_proxy: expect.any(String) }),
    ]);
    expect((await callTool('neko_rule_details', { rule: 'Streaming' })).data).toMatchObject({
      rule: 'Streaming',
      domains: [{ domain: 'example.test', totalDownload: 320 }],
      ips: [{ ip: '192.0.2.10', totalDownload: 320 }],
      proxies: [
        { name: 'Tokyo', totalDownload: 250, totalConnections: 2 },
        { name: 'Seoul', totalDownload: 70, totalConnections: 1 },
      ],
    });
    expect((await callTool('neko_policy_chains')).data).toMatchObject({
      ruleProxyMap: expect.arrayContaining([{ rule: 'Streaming', proxies: ['Seoul', 'Tokyo'] }]),
    });
  });

  it('searches ranked destinations and returns rule, chain and cached IP metadata', async () => {
    db.saveIPGeolocation('192.0.2.10', {
      country: 'JP', country_name: 'Japan', city: 'Tokyo', asn: 'AS64496', as_name: 'Example Network',
      as_domain: 'example.test', continent: 'AS', continent_name: 'Asia',
    });
    db.batchUpdateTrafficStats(backendId, [
      traffic(),
      traffic({ domain: 'other.test', ip: '192.0.2.20', download: 990 }),
    ]);
    const location = { ip: '192.0.2.10', asn: 'AS64496', geoIP: { countryCode: 'JP' } };
    expect((await callTool('neko_top_domains', { search: 'example', limit: 1 })).data).toMatchObject({
      total: 1,
      data: [{ domain: 'example.test', rules: ['Streaming'], chains: ['Tokyo > Asia > Streaming'], ipDetails: [location] }],
    });
    expect((await callTool('neko_top_ips', { search: '192.0.2.10' })).data).toMatchObject({
      total: 1,
      data: [{ ...location, rules: ['Streaming'], chains: ['Tokyo > Asia > Streaming'] }],
    });
  });

  it('caps ranked results and returns an error for oversized JSON content', async () => {
    const ranked = Array.from({ length: 52 }, (_, index) => traffic({ sourceIP: `198.51.100.${index + 1}` }));
    db.batchUpdateTrafficStats(backendId, ranked);
    expect((await callTool('neko_devices', { limit: 100 })).data).toHaveLength(50);

    vi.spyOn(app.statsService, 'getRuleStatsWithRouting').mockResolvedValueOnce([{
      rule: 'x'.repeat(64 * 1024), finalProxy: 'Tokyo', lastSeen: '',
      totalUpload: 100, totalDownload: 250, totalConnections: 2,
    }]);
    expect(await callTool('neko_top_rules')).toEqual({
      isError: true, data: { error: expect.stringContaining('exceeds 64 KiB') },
    });
  });
});
