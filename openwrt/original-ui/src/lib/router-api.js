const base = '/neko-lite/api/';
const defaultLimit = 500;
const minute = 60_000;
const snapshots = new Map();
const date = seconds => new Date(seconds * 1000).toISOString();
const total = row => row.totalDownload + row.totalUpload;
const byTraffic = (a, b) => total(b) - total(a) || b.totalConnections - a.totalConnections;
const amount = { totalUpload: 0, totalDownload: 0, totalConnections: 0 };

async function read(resource) {
  const response = await fetch(base + resource, { cache: 'no-store' });
  if (!response.ok) throw new Error('Router API ' + response.status);
  return response.json();
}

export function resetRouterAPI() {
  snapshots.clear();
}

function rangeSeconds(range, minutes = 1440) {
  const end = range?.end ? Date.parse(range.end) : Date.now();
  const start = range?.start ? Date.parse(range.start) : end - minutes * minute;
  return [Math.floor(start / minute) * 60, Math.floor(end / minute) * 60];
}

export function detailData(range) {
  const [start, end] = rangeSeconds(range);
  const key = start + ':' + end;
  const old = snapshots.get(key);
  if (old && old.expires > Date.now()) return old.request;
  const request = read('details?' + new URLSearchParams({ start, end })).then(data => {
    const paths = new Map();
    for (const row of data.rows) {
      const path = row.p || '';
      if (!paths.has(path)) paths.set(path, path ? path.split('\x1f') : ['DIRECT']);
      row.path = paths.get(path);
      row.proxy = row.path[0];
    }
    return data;
  });
  const entry = { request, expires: Date.now() + 8000 };
  snapshots.delete(key);
  snapshots.set(key, entry);
  if (snapshots.size > 3) snapshots.delete(snapshots.keys().next().value);
  request.catch(() => { if (snapshots.get(key) === entry) snapshots.delete(key); });
  return request;
}

function add(target, row) {
  target.totalUpload += row.up;
  target.totalDownload += row.down;
  target.totalConnections += row.connections || 0;
}

function group(rows, dimension, filter = () => true) {
  const fields = { d: 'domain', i: 'ip', s: 'sourceIP', c: 'country', r: 'rule', proxy: 'chain' };
  const groups = new Map();
  for (const row of rows) {
    const key = row[dimension];
    if (!key || !filter(row)) continue;
    let item = groups.get(key);
    if (!item) {
      item = { [fields[dimension]]: key, ...amount, seen: 0 };
      if (dimension === 'd') Object.assign(item, { ips: new Set(), rules: new Set(), chains: new Set() });
      if (dimension === 'i') Object.assign(item, { domains: new Set(), chains: new Set() });
      if (dimension === 'c') Object.assign(item, { countryName: key, continent: '' });
      groups.set(key, item);
    }
    add(item, row);
    if (row.t >= item.seen) {
      item.seen = row.t;
      if (dimension === 'r') item.finalProxy = row.proxy;
      if (dimension === 'i' && row.c) item.geoIP = { countryCode: row.c, countryName: row.c };
    }
    if (dimension === 'd') {
      if (row.i) item.ips.add(row.i);
      item.rules.add(row.r);
      item.chains.add(row.proxy);
    }
    if (dimension === 'i') {
      if (row.d) item.domains.add(row.d);
      item.chains.add(row.proxy);
    }
  }
  return Array.from(groups.values(), ({ seen, ...item }) => {
    item.lastSeen = date(seen);
    for (const key of ['ips', 'domains', 'rules', 'chains']) {
      if (item[key] instanceof Set) item[key] = Array.from(item[key]).sort();
    }
    return item;
  });
}

async function list(range, dimension, limit, filter) {
  return group((await detailData(range)).rows, dimension, filter).sort(byTraffic).slice(0, limit);
}

async function page(dimension, options = {}) {
  const { limit = 10, offset = 0, search = '', sortBy = 'totalDownload', sortOrder = 'desc' } = options;
  const q = search.trim().toLowerCase();
  const label = dimension === 'd' ? 'domain' : 'ip';
  const rows = group((await detailData(options)).rows, dimension, row => row[dimension]?.toLowerCase().includes(q));
  const direction = sortOrder === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const left = Object.hasOwn(a, sortBy) ? a[sortBy] : a.totalDownload;
    const right = Object.hasOwn(b, sortBy) ? b[sortBy] : b.totalDownload;
    const order = typeof left === 'number' ? left - right : String(left).localeCompare(String(right));
    return direction * order || a[label].localeCompare(b[label]);
  });
  return { data: rows.slice(offset, offset + limit), total: rows.length };
}

function matching(dimension, value, device, proxy) {
  return row => row[dimension] === value && (!device || row.s === device) && (!proxy || row.proxy === proxy);
}

function matchingRule(rule, dimension, value) {
  return row => row.r === rule && row[dimension] === value;
}

function historyRows(details, snapshot) {
  const recent = snapshot.history || [];
  if (!details?.historyBefore) return recent;
  return [
    ...(details.history || []).map(row => ({ ...row, bucketSize: 3600 })),
    ...recent.filter(row => row.at >= details.historyBefore),
  ];
}

export function dashboardData(details, snapshot, range) {
  const rows = details?.rows || [];
  const domains = group(rows, 'd').sort(byTraffic);
  const ips = group(rows, 'i').sort(byTraffic);
  const proxies = group(rows, 'proxy').sort(byTraffic);
  const countries = group(rows, 'c').sort(byTraffic);
  const devices = group(rows, 's').sort(byTraffic);
  const [start, end] = rangeSeconds(range);
  const step = snapshot.bucketSize || 300;
  const stats = { ...amount };
  for (const bucket of historyRows(details, snapshot)) {
    if (bucket.at + (bucket.bucketSize || step) > start && bucket.at <= end) add(stats, bucket);
  }
  return {
    ...stats, totalDomains: domains.length, totalIPs: ips.length,
    totalProxies: proxies.length, totalRules: new Set(rows.map(row => row.r)).size,
    activeConnections: snapshot.active, topDomains: domains.slice(0, 10),
    topIPs: ips.slice(0, 10), proxyStats: proxies, countryStats: countries, deviceStats: devices,
  };
}

async function trend(minutes, bucketMinutes, range, timezone = 0) {
  const snapshot = await read('snapshot');
  const [start, end] = rangeSeconds(range, minutes);
  const collectedStep = snapshot.bucketSize || 300;
  const extended = snapshot.retentionDays > 1 && start < snapshot.updated - 86_460;
  const details = extended ? await detailData(range) : null;
  const sourceStep = details?.historyBefore ? 3600 : collectedStep;
  const step = Math.max(sourceStep, Math.ceil(bucketMinutes * 60 / sourceStep) * sourceStep);
  const points = new Map();
  for (const row of historyRows(details, snapshot)) {
    if (row.at + (row.bucketSize || collectedStep) <= start || row.at > end) continue;
    const time = Math.floor((row.at + timezone * 60) / step) * step - timezone * 60;
    if (!points.has(time)) points.set(time, { time: date(time), upload: 0, download: 0 });
    const point = points.get(time);
    point.upload += row.up;
    point.download += row.down;
  }
  return Array.from(points.values()).sort((a, b) => a.time.localeCompare(b.time));
}

function flowGraph(rows) {
  const nodes = [], links = [];
  const index = new Map(), edgeIndex = new Map(), paths = new Map();
  let maxLayer = 0;
  for (const row of rows) {
    const forward = row.path.slice().reverse();
    if (forward.length > 1 && forward[0] === row.r) forward.shift();
    const path = [row.r, ...forward];
    maxLayer = Math.max(maxLayer, path.length - 1);
    if (!paths.has(row.r)) paths.set(row.r, { nodes: new Set(), links: new Set() });
    const active = paths.get(row.r);
    let previous;
    path.forEach((name, layer) => {
      const nodeType = layer === 0 ? 'rule' : layer === path.length - 1 ? 'proxy' : 'group';
      const key = [layer, nodeType, name].join('\x1f');
      if (!index.has(key)) {
        index.set(key, nodes.length);
        nodes.push({ name, layer, nodeType, ...amount, rules: new Set() });
      }
      const id = index.get(key);
      add(nodes[id], row);
      nodes[id].rules.add(row.r);
      active.nodes.add(id);
      if (previous !== undefined) {
        const key = previous + ':' + id;
        if (!edgeIndex.has(key)) {
          edgeIndex.set(key, links.length);
          links.push({ source: previous, target: id, rules: new Set() });
        }
        const edge = edgeIndex.get(key);
        links[edge].rules.add(row.r);
        active.links.add(edge);
      }
      previous = id;
    });
  }
  return {
    nodes: nodes.map(node => ({ ...node, rules: Array.from(node.rules) })),
    links: links.map(link => ({ ...link, rules: Array.from(link.rules) })),
    rulePaths: Object.fromEntries(Array.from(paths, ([rule, path]) => [rule, {
      nodeIndices: Array.from(path.nodes), linkIndices: Array.from(path.links),
    }])),
    maxLayer,
  };
}

async function ruleFlow(range) {
  const { rows } = await detailData(range);
  const paths = new Map();
  for (const row of rows) {
    const key = row.r + '\x1f' + row.p;
    if (!paths.has(key)) paths.set(key, { ...row, up: 0, down: 0, connections: 0 });
    const item = paths.get(key);
    item.up += row.up;
    item.down += row.down;
    item.connections += row.connections || 0;
  }
  return flowGraph(Array.from(paths.values()).sort((a, b) => (b.down + b.up) - (a.down + a.up)).slice(0, 2000));
}

async function health({ from, to } = {}) {
  const start = from ? Date.parse(from + ':00Z') : 0;
  const end = to ? Date.parse(to + ':00Z') : Date.now();
  const query = from && to ? '?' + new URLSearchParams({ start: start / 1000, end: end / 1000 }) : '';
  const points = ((await read('health' + query)) || []).filter(point => point.time >= start && point.time <= end);
  return [{
    backendId: 1,
    backendName: 'OpenClash',
    points: points.map(point => ({
      ...point, time: new Date(point.time).toISOString(),
      server_latency_ms: null, message: point.message || null,
    })),
  }];
}

export const api = {
  getDomains: (_backend, options) => page('d', options),
  getIPs: (_backend, options) => page('i', options),
  getProxies: (_backend, limit, range) => list(range, 'proxy', limit),
  getRules: (_backend, limit, range) => list(range, 'r', limit),
  getDevices: (_backend, limit, range) => list(range, 's', limit),
  getTrafficTrendAggregated: (_backend, minutes, bucketMinutes, range, tz) => trend(minutes, bucketMinutes, range, tz),
  getDomainProxyStats: (domain, _backend, range, device, proxy) =>
    list(range, 'proxy', defaultLimit, matching('d', domain, device, proxy)),
  getDomainIPDetails: (domain, _backend, range, device, proxy) =>
    list(range, 'i', defaultLimit, matching('d', domain, device, proxy)),
  getIPProxyStats: (ip, _backend, range, device, proxy) =>
    list(range, 'proxy', defaultLimit, matching('i', ip, device, proxy)),
  getIPDomainDetails: (ip, _backend, range, device, limit = defaultLimit, proxy) =>
    list(range, 'd', limit, matching('i', ip, device, proxy)),
  getProxyDomains: (proxy, _backend, range, limit = defaultLimit) => list(range, 'd', limit, matching('proxy', proxy)),
  getProxyIPs: (proxy, _backend, range, limit = defaultLimit) => list(range, 'i', limit, matching('proxy', proxy)),
  getDeviceDomains: (device, _backend, range, limit = defaultLimit) => list(range, 'd', limit, matching('s', device)),
  getDeviceIPs: (device, _backend, range, limit = defaultLimit) => list(range, 'i', limit, matching('s', device)),
  getRuleDomains: (rule, _backend, range, limit = defaultLimit) => list(range, 'd', limit, matching('r', rule)),
  getRuleIPs: (rule, _backend, range, limit = defaultLimit) => list(range, 'i', limit, matching('r', rule)),
  getRuleDomainProxyStats: (rule, domain, _backend, range) =>
    list(range, 'proxy', defaultLimit, matchingRule(rule, 'd', domain)),
  getRuleDomainIPDetails: (rule, domain, _backend, range, limit = defaultLimit) =>
    list(range, 'i', limit, matchingRule(rule, 'd', domain)),
  getRuleIPProxyStats: (rule, ip, _backend, range) =>
    list(range, 'proxy', defaultLimit, matchingRule(rule, 'i', ip)),
  getRuleIPDomainDetails: (rule, ip, _backend, range, limit = defaultLimit) =>
    list(range, 'd', limit, matchingRule(rule, 'i', ip)),
  getAllRuleChainFlows: (_backend, range) => ruleFlow(range),
  getGatewayRules: () => read('gateway/rules'),
  getGatewayProxies: () => read('gateway/proxies'),
  getGatewayProviders: () => read('gateway/providers'),
  getBackendHealthHistory: health,
};
