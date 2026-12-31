import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { TimeRange, TimeRangeQuery } from '../stats/stats.types.js';

const TOP_DEFAULT = 15;
const TOP_MAX = 50;
const HOUR_DEFAULT = 24;
const HOUR_MAX = 720;
const MAX_RESULT_BYTES = 64 * 1024;
const RULE_NAMES = 'For multi-hop chains, buildRuleName aggregates rule names under the top-level policy group.';
const QUERY_SCOPE = ' Omit backendId for the active backend. Supply start and end together for an ISO datetime range.';

const scopeInput = {
  backendId: z.number().int().positive().optional().describe('Backend ID from neko_list_backends. Defaults to the active backend.'),
  start: z.string().optional().describe('Range start as an ISO datetime, inclusive. Pair with end.'),
  end: z.string().optional().describe('Range end as an ISO datetime, inclusive. Pair with start.'),
};

const limitInput = z.number().int().optional().describe('Rows per list. Default 15; values above 50 are capped.');
const rankingInput = { ...scopeInput, limit: limitInput };
const searchInput = z.string().optional().describe('Filter using the same search as the dashboard.');
type QueryArgs = TimeRangeQuery & { backendId?: number };

// Match getTimeRange in stats.controller.ts, including the showcase retention window.
function parseTimeRange({ start, end }: TimeRangeQuery, showcase: boolean): TimeRange | string {
  if (showcase) {
    const now = new Date();
    const earliest = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const startDate = start ? new Date(start) : earliest;
    const endDate = start && end ? new Date(end) : now;
    const clampedStart = startDate < earliest ? earliest : startDate;
    const validEnd = Number.isNaN(endDate.getTime()) ? now : endDate;
    if (Number.isNaN(clampedStart.getTime()) || clampedStart > validEnd) {
      return { start: earliest.toISOString(), end: now.toISOString(), active: true };
    }
    return { start: clampedStart.toISOString(), end: validEnd.toISOString(), active: true };
  }

  if (!start && !end) return { active: false };
  if (!start || !end) return 'Both start and end must be provided together';

  const startDate = new Date(start);
  const endDate = new Date(end);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return 'Invalid time range format, expected ISO datetime';
  }
  if (startDate > endDate) return 'start must be less than or equal to end';
  return { start: startDate.toISOString(), end: endDate.toISOString(), active: true };
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message }) }] };
}

function asText(data: unknown): CallToolResult {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > MAX_RESULT_BYTES) {
    return toolError('The result exceeds 64 KiB. Use a smaller limit, a narrower search, or a shorter time range.');
  }
  return { content: [{ type: 'text', text }] };
}

async function enrichRows<T, R>(rows: T[], enrich: (row: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  // Limit simultaneous detail reads when StatsService routes to ClickHouse.
  for (let offset = 0; offset < rows.length; offset += 5) {
    result.push(...await Promise.all(rows.slice(offset, offset + 5).map(enrich)));
  }
  return result;
}

interface RuleFlow {
  nodes: Array<{ name: string; totalUpload: number; totalDownload: number; totalConnections: number }>;
  links: Array<{ source: number; target: number }>;
}

function proxyBreakdown(flow: RuleFlow, limit: number) {
  const intermediateNodes = new Set(flow.links.map(({ source }) => source));
  return flow.nodes
    .filter((_node, index) => !intermediateNodes.has(index))
    .sort((a, b) => (b.totalUpload + b.totalDownload) - (a.totalUpload + a.totalDownload))
    .slice(0, limit);
}

export function registerMcpTools(server: McpServer, fastify: FastifyInstance): void {
  const stats = fastify.statsService;
  const annotations = { readOnlyHint: true, openWorldHint: false };
  const parseLimit = (limit?: number) =>
    stats.parseLimit(limit?.toString(), TOP_DEFAULT, TOP_MAX);
  const rankingOptions = (limit?: number, search?: string) =>
    ({ limit: parseLimit(limit), search, sortBy: 'totalTraffic', sortOrder: 'desc' });

  async function query(
    args: QueryArgs,
    read: (backendId: number, range: TimeRange) => Promise<unknown>,
  ): Promise<CallToolResult> {
    const timeRange = parseTimeRange(args, fastify.authService.isShowcaseMode());
    if (typeof timeRange === 'string') return toolError(timeRange);

    const backendId = stats.resolveBackendId(args.backendId?.toString());
    if (backendId === null) return toolError('No backend specified or active');

    try {
      return asText(await read(backendId, timeRange));
    } catch (error: unknown) {
      if (error instanceof Error && error.message === 'Backend not found') {
        return toolError(error.message);
      }
      fastify.log.error({ err: error }, 'MCP statistics query failed');
      return toolError('Unable to read traffic statistics');
    }
  }

  server.registerTool('neko_list_backends', {
    description: 'List configured Neko Master backends with ID, name, gateway type, active flag and current health status.',
    inputSchema: {},
    annotations,
  }, () => asText(fastify.backendService.getAllBackends().map(({ id, name, type, is_active, health }) => ({
    id, name, type, active: Boolean(is_active), health: health?.status ?? 'unknown',
  }))));

  server.registerTool('neko_traffic_summary', {
    description: 'Get total upload and download bytes, connection count and unique destination counts.' + QUERY_SCOPE,
    inputSchema: scopeInput,
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const { totalUpload, totalDownload, totalConnections, totalDomains, totalIPs } =
      await stats.getSummaryWithRouting(backendId, range);
    return { backendId, totalUpload, totalDownload, totalConnections, totalDomains, totalIPs };
  }));

  server.registerTool('neko_top_rules', {
    description: 'Rank rule hits by traffic, with rule name, final_proxy, upload/download bytes and connection count. ' +
      RULE_NAMES + QUERY_SCOPE,
    inputSchema: rankingInput,
    annotations,
  }, (args) => query(args, async (backendId, range) =>
    (await stats.getRuleStatsWithRouting(backendId, range))
      .slice(0, parseLimit(args.limit))
      .map(({ finalProxy, ...row }) => ({ ...row, final_proxy: finalProxy })),
  ));

  server.registerTool('neko_rule_details', {
    description: 'Drill into a single rule using its exact name from neko_top_rules. Returns top domains, top IPs and ' +
      'traffic by terminal proxy in the observed rule chain flow. ' + RULE_NAMES + QUERY_SCOPE,
    inputSchema: {
      ...rankingInput,
      rule: z.string().min(1).describe('Exact rule name returned by neko_top_rules.'),
    },
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const { rule } = args;
    const limit = parseLimit(args.limit);
    const [domains, ips, flow] = await Promise.all([
      stats.getRuleDomainsWithRouting(backendId, rule, range, limit),
      stats.getRuleIPsWithRouting(backendId, rule, range, limit),
      stats.getRuleChainFlowWithRouting(backendId, rule, range) as Promise<RuleFlow>,
    ]);
    return { rule, domains, ips, proxies: proxyBreakdown(flow, limit) };
  }));

  server.registerTool('neko_top_domains', {
    description: 'Rank destination domains by traffic. Returns observed rules, chains and up to three associated IPs ' +
      'per domain with cached ASN/GeoIP when available. ' + RULE_NAMES + QUERY_SCOPE,
    inputSchema: { ...rankingInput, search: searchInput },
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const { data, total } = await stats.getDomainStatsPaginatedWithRouting(
      backendId, range, rankingOptions(args.limit, args.search),
    );
    return {
      total,
      data: await enrichRows(data, async (row) => {
        const ips = await stats.getDomainIPDetailsWithRouting(backendId, row.domain, range, 3);
        return { ...row, ipDetails: ips.map(({ ip, asn, geoIP }) => ({ ip, asn, geoIP })) };
      }),
    };
  }));

  server.registerTool('neko_top_ips', {
    description: 'Rank destination IPs by traffic, with policy chains and cached ASN/GeoIP. Rule names come from ' +
      'the top ten associated domains in retained traffic detail. IP-only traffic can have no rule evidence here. ' +
      RULE_NAMES + QUERY_SCOPE,
    inputSchema: { ...rankingInput, search: searchInput },
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const { data, total } = await stats.getIPStatsPaginatedWithRouting(
      backendId, range, rankingOptions(args.limit, args.search),
    );
    return {
      total,
      rulesSource: 'Top 10 associated domains in retained traffic detail',
      data: await enrichRows(data, async (row) => {
        const details = await stats.getIPDomainDetailsWithRouting(backendId, row.ip, range, 10);
        return { ...row, rules: [...new Set(details.flatMap(({ rules }) => rules))] };
      }),
    };
  }));

  server.registerTool('neko_policy_chains', {
    description: 'Rank policy chain or proxy traffic and show the backend-wide rule-to-proxy map. ' +
      'The time range filters traffic totals; the map covers all retained data. ' + RULE_NAMES + QUERY_SCOPE,
    inputSchema: rankingInput,
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const limit = parseLimit(args.limit);
    const [proxies, ruleProxyMap] = await Promise.all([
      stats.getProxyStatsWithRouting(backendId, range),
      stats.getRuleProxyMapWithRouting(backendId) as Promise<Array<{ rule: string; proxies: string[] }>>,
    ]);
    return {
      proxies: proxies.slice(0, limit),
      ruleProxyMap: ruleProxyMap.slice(0, limit),
      totalRuleMappings: ruleProxyMap.length,
    };
  }));

  server.registerTool('neko_countries', {
    description: 'Rank destination countries by traffic and show upload/download bytes and connection counts.' + QUERY_SCOPE,
    inputSchema: rankingInput,
    annotations,
  }, (args) => query(args, async (backendId, range) => {
    const limit = parseLimit(args.limit);
    return (await stats.getCountryStatsWithRouting(backendId, range, limit)).slice(0, limit);
  }));

  server.registerTool('neko_trend', {
    description: 'Get hourly upload/download bytes and connection counts, newest hour first.' + QUERY_SCOPE,
    inputSchema: {
      ...scopeInput,
      hours: z.number().int().optional().describe('Maximum number of hourly buckets. Default 24, cap 720.'),
    },
    annotations,
  }, (args) => query(args, (backendId, range) => stats.getHourlyStatsWithRouting(
    backendId, range, stats.parseLimit(args.hours?.toString(), HOUR_DEFAULT, HOUR_MAX),
  )));

  server.registerTool('neko_devices', {
    description: 'Rank client devices by source IP and show their upload/download bytes and connection counts.' + QUERY_SCOPE,
    inputSchema: rankingInput,
    annotations,
  }, (args) => query(args, (backendId, range) =>
    stats.getDeviceStatsWithRouting(backendId, range, parseLimit(args.limit)),
  ));
}
