import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider, useTranslations } from 'use-intl';
import { Activity, Globe, Link2, MapPin, Route, Server, Smartphone } from 'lucide-react';
import '@fontsource-variable/geist';
import '@/app/globals.css';
import zh from '@/messages/zh.json';
import en from '@/messages/en.json';
import { StatsCards } from '@/components/features/stats/stats-cards';
import { TrafficTrendChart } from '@/components/features/stats/charts/trend-chart';
import { CountryFlag } from '@/components/features/countries/country-flag';
import { TopDomainsSimple } from '@/components/overview/top-domains-simple';
import { TopProxiesSimple } from '@/components/overview/top-proxies-simple';
import { TopCountriesSimple } from '@/components/overview/top-countries-simple';
import { RouterNavigation } from '@/components/layout/router-navigation';
import { RouterHeader } from '@/components/layout/router-header';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatBytes } from '@/lib/utils';
import { useCountryName } from '@/lib/i18n-country';

const route = 'http://' + location.hostname + '/cgi-bin/luci/admin/services/neko-lite';
const api = '/neko-lite/api/';
const zero = { down: 0, up: 0 };
const detailKinds = {
  rules: [4, Route], domains: [0, Globe], countries: [5, MapPin],
  proxies: [3, Server], devices: [2, Smartphone]
};
const rangeHours = { '30m': 0.5, '1h': 1, '24h': 24 };
const fmtCount = (value, locale) => (value ?? 0).toLocaleString(locale);

function pref(name, fallback) {
  try { return localStorage.getItem(name) ?? fallback; } catch { return fallback; }
}

function savePref(name, value) {
  try { localStorage.setItem(name, value); } catch {}
}

function ranked(data, index) {
  return (data?.ranks?.[index] || []).map(({ label, down, up, connections }) => ({
    label, totalDownload: down, totalUpload: up, totalConnections: connections || 0
  }));
}

function windowBuckets(data, hours) {
  const end = data?.updated ?? Date.now() / 1000;
  const start = end - hours * 3600;
  const step = data?.bucketSize || 300;
  return (data?.history || []).filter(({ at }) => at + step > start && at <= end);
}

function overviewData(data, hours) {
  const buckets = windowBuckets(data, hours);
  const totals = buckets.reduce((sum, row) => ({
    totalDownload: sum.totalDownload + row.down,
    totalUpload: sum.totalUpload + row.up,
    totalConnections: sum.totalConnections + (row.connections || 0)
  }), { totalDownload: 0, totalUpload: 0, totalConnections: 0 });
  return {
    ...totals,
    totalDomains: data?.rankCounts?.[0] || 0,
    totalRules: data?.rankCounts?.[4] || 0,
    topDomains: ranked(data, 0).map((entry) => ({ ...entry, domain: entry.label })),
    proxyStats: ranked(data, 3).map((entry) => ({ ...entry, chain: entry.label })),
    countryStats: ranked(data, 5).map((entry) => ({ ...entry, country: entry.label }))
  };
}

function TrendAndRankings({ data, summary, hours, onNavigate, locale }) {
  const [range, setRange] = useState('24h');
  const [domainSort, setDomainSort] = useState('traffic');
  const [proxySort, setProxySort] = useState('traffic');
  const [countrySort, setCountrySort] = useState('traffic');
  const options = Object.keys(rangeHours).filter((key) => rangeHours[key] <= hours);
  const activeRange = options.includes(range) ? range : options.at(-1);
  const points = useMemo(() => {
    const buckets = windowBuckets(data, rangeHours[activeRange]);
    const step = data?.bucketSize || 300;
    const actual = new Map(buckets.map(row => [row.at, row]));
    const rows = [];
    const end = Math.floor((data?.updated || Date.now() / 1000) / step) * step;
    if (buckets.length) {
      for (let at = buckets[0].at; at <= end; at += step) {
        const row = actual.get(at) || zero;
        rows.push({time: new Date(at * 1000).toISOString(), upload: row.up, download: row.down});
      }
    }
    return rows;
  }, [data, activeRange]);
  return <div className="space-y-6">
    <div>
      <TrafficTrendChart
        data={points} granularity="minute" bucketMinutes={(data?.bucketSize || 300) / 60}
        rangeEnd={new Date((data?.updated || Date.now() / 1000) * 1000).toISOString()}
        timeRange={activeRange} timeRangeOptions={options} onTimeRangeChange={setRange}
      />
      <details className="mt-2 rounded-lg text-xs px-2 text-muted-foreground">
        <summary className="cursor-pointer">{locale === 'zh' ? '趋势数据明细' : 'Trend data'}</summary>
        <div className="max-h-64 overflow-auto" tabIndex={0} role="region" aria-label={locale === 'zh' ? '趋势数据明细' : 'Trend data'}>
          <table className="w-full text-left">
            <thead className="sticky top-0 bg-background"><tr><th scope="col">{locale === 'zh' ? '时间' : 'Time'}</th><th scope="col">{locale === 'zh' ? '下载' : 'Download'}</th><th scope="col">{locale === 'zh' ? '上传' : 'Upload'}</th></tr></thead>
            <tbody>{points.map(row => <tr key={row.time}><th scope="row">{new Date(row.time).toLocaleString(locale)}</th><td>{formatBytes(row.download)}</td><td>{formatBytes(row.upload)}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </div>
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <TopDomainsSimple domains={summary.topDomains} sortBy={domainSort} onSortChange={setDomainSort} onViewAll={() => onNavigate('domains')} />
      <TopProxiesSimple proxies={summary.proxyStats} sortBy={proxySort} onSortChange={setProxySort} onViewAll={() => onNavigate('proxies')} />
      <TopCountriesSimple countries={summary.countryStats} sortBy={countrySort} onSortChange={setCountrySort} onViewAll={() => onNavigate('countries')} />
    </div>
  </div>;
}

function Details({ tab, data, locale }) {
  const nav = useTranslations('nav');
  const name = useCountryName();
  const [query, setQuery] = useState('');
  const [by, setBy] = useState('traffic');
  const [ascending, setAscending] = useState(false);
  const [showIPs, setShowIPs] = useState(false);
  const [index, Icon] = detailKinds[tab];
  const labels = locale === 'zh'
    ? { sample: '最近一小时的活跃连接采样', search: '筛选当前排行', down: '下载', up: '上传', connections: '连接数', traffic: '总流量', empty: '暂无符合条件的采样记录', host: '域名', ip: '目标 IP' }
    : { sample: 'Connection samples from the last hour', search: 'Filter this ranking', down: 'Download', up: 'Upload', connections: 'Connections', traffic: 'Total', empty: 'No matching samples', host: 'Domains', ip: 'Destination IP' };
  const visibleLabel = (entry) => tab === 'countries' ? name(entry.label, entry.label) : entry.label;
  const score = (entry) => by === 'traffic' ? entry.totalDownload + entry.totalUpload : entry['total' + by[0].toUpperCase() + by.slice(1)];
  const rows = ranked(data, showIPs ? 1 : index).filter(entry => visibleLabel(entry).toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => (score(a) - score(b)) * (ascending ? 1 : -1));
  const order = key => {
    setAscending(key === by ? !ascending : false);
    setBy(key);
  };
  return <Card>
    <CardHeader>
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <div><CardTitle className="flex gap-2 items-center"><Icon className="size-5" />{nav(tab)}</CardTitle><p className="mt-2 text-xs text-muted-foreground">{labels.sample}</p></div>
        <input type="search" aria-label={labels.search} placeholder={labels.search} value={query} onChange={event => setQuery(event.target.value)} className="h-9 max-w-full rounded-lg border bg-background px-3 text-sm" />
      </div>
      {tab === 'domains' && <div className="mt-3 flex gap-2">
        <button className="rounded-lg px-3 py-1 bg-muted text-sm" aria-pressed={!showIPs} onClick={() => setShowIPs(false)}>{labels.host}</button>
        <button className="rounded-lg px-3 py-1 bg-muted text-sm" aria-pressed={showIPs} onClick={() => setShowIPs(true)}>{labels.ip}</button>
      </div>}
    </CardHeader>
    <CardContent>
      <div className="overflow-x-auto max-w-full" role="region" aria-label={nav(tab)} tabIndex={0}>
        <table className="w-full min-w-[440px] text-sm text-left">
          <caption className="sr-only">{labels.sample}</caption>
          <thead className="bg-muted/40">
            <tr><th scope="col" className="px-3 py-2">{showIPs ? labels.ip : nav(tab)}</th>
              {['down', 'up', 'connections', 'traffic'].map(kind => {
                const key = {down:'download',up:'upload'}[kind] || kind;
                return <th key={kind} scope="col" className="px-2 py-2 text-right" aria-sort={by === key ? ascending ? 'ascending' : 'descending' : undefined}>
                  <button className="whitespace-nowrap px-1 py-1" onClick={() => order(key)}>{labels[kind]}{by === key ? ascending ? ' ↑' : ' ↓' : ''}</button>
                </th>;
              })}
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {rows.map(row => <tr key={row.label} className="border-b last:border-0">
              <th scope="row" className="px-3 py-3 font-medium wrap-anywhere">{tab === 'countries' && <CountryFlag country={row.label} className="mr-2 inline-block" />}{visibleLabel(row)}</th>
              <td className="text-right px-2 whitespace-nowrap text-blue-600 dark:text-blue-400">{formatBytes(row.totalDownload)}</td>
              <td className="text-right px-2 whitespace-nowrap text-purple-600 dark:text-purple-400">{formatBytes(row.totalUpload)}</td>
              <td className="text-right px-2 whitespace-nowrap">{fmtCount(row.totalConnections, locale)}</td>
              <td className="text-right px-2 font-semibold whitespace-nowrap">{formatBytes(row.totalUpload + row.totalDownload)}</td>
            </tr>)}
            {!rows.length && <tr><td colSpan={5} className="text-center px-3 py-8 text-muted-foreground">{labels.empty}</td></tr>}
          </tbody>
        </table>
      </div>
    </CardContent>
  </Card>;
}

function Health({ data, locale }) {
  const nav = useTranslations('nav');
  const zhLocale = locale === 'zh';
  return <Card>
    <CardHeader><CardTitle className="flex gap-2 items-center"><Activity className="size-5" />{nav('health')}</CardTitle></CardHeader>
    <CardContent>
      <dl className="grid sm:grid-cols-3 gap-4">
        <div><dt className="text-muted-foreground text-xs">{zhLocale ? '采集状态' : 'Collector status'}</dt><dd>{data?.status === 'ready' ? (zhLocale ? '正常' : 'Ready') : (zhLocale ? '待检查' : 'Check collector')}</dd></div>
        <div><dt className="text-muted-foreground text-xs">{zhLocale ? '活跃连接' : 'Active connections'}</dt><dd>{fmtCount(data?.active, locale)}</dd></div>
        <div><dt className="text-muted-foreground text-xs">{zhLocale ? '最近一次采集' : 'Last successful sample'}</dt><dd>{data?.lastOK ? new Date(data.lastOK * 1000).toLocaleString(locale) : '—'}</dd></div>
      </dl>
    </CardContent>
  </Card>;
}

function App() {
  const [locale, setLocale] = useState(() => pref('neko-language', 'zh') === 'en' ? 'en' : 'zh');
  const [dark, setDark] = useState(() => pref('neko-theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') === 'dark');
  const [mode, setMode] = useState('loading');
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [tab, setTab] = useState('overview');
  const [hours, setHours] = useState(24);
  const [refresh, setRefresh] = useState(true);
  const summary = useMemo(() => overviewData(data, hours), [data, hours]);
  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.classList.toggle('light', !dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  }, [dark, locale]);

  const load = useCallback(async (signal) => {
    try {
      const response = await fetch(api + 'snapshot', {signal, cache:'no-store'});
      if (response.status === 401) {
        setMode('login');
        return;
      }
      if (!response.ok)
        throw new Error();
      setData(await response.json());
      setMode('ready');
      setLoadError(false);
    } catch (error) {
      if (error.name !== 'AbortError')
        setLoadError(true);
    }
  }, []);
  useEffect(() => {
    const stop = new AbortController();
    const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
    if (ticket)
      history.replaceState(null, '', location.pathname);
    const start = async () => {
      if (ticket) {
        try { await fetch(api + 'login', { method:'POST', body:ticket, signal:stop.signal }); } catch {}
      }
      if (!stop.signal.aborted)
        await load(stop.signal);
    };
    void start();
    return () => stop.abort();
  }, [load]);
  useEffect(() => {
    if (mode !== 'ready' || !refresh)
      return;
    const stop = new AbortController();
    let running = false;
    const id = setInterval(async () => {
      if (document.hidden || running)
        return;
      running = true;
      await load(stop.signal);
      running = false;
    }, 5000);
    return () => { clearInterval(id); stop.abort(); };
  }, [load, mode, refresh]);
  const navigate = (next) => {
    setTab(next);
    window.scrollTo(0, 0);
  };
  const logout = async () => {
    const result = await fetch(api + 'logout', {method:'POST'}).catch(() => null);
    if (result?.ok)
      setMode('login');
  };
  const translated = locale === 'zh';
  if (mode !== 'ready') {
    return <main className="grid min-h-dvh place-items-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader><img src="/neko-lite/original/logo.png" width="52" height="52" alt="" /><CardTitle>Neko Master</CardTitle></CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground mb-4">{loadError ? '采集器暂时无法连接，请稍候重试。' : mode === 'loading' ? '正在连接路由器…' : '请从「服务 → Neko Lite」登录流量面板。'}</p>
          {mode === 'login' && <a href={route} className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground"><Link2 className="size-4" />前往 LuCI 登录</a>}
          {loadError && <button className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground" onClick={() => load()}>重试</button>}
        </CardContent>
      </Card>
    </main>;
  }
  return <IntlProvider locale={locale} messages={translated ? zh : en} timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}>
    <div className="flex min-h-screen bg-background">
      <RouterNavigation active={tab} onNavigate={navigate} ready={data?.status === 'ready'} settingsURL={route + '/config'} />
      <main className="flex-1 min-w-0 lg:ml-0">
        <RouterHeader status={data?.status} hours={hours} onHours={setHours} refresh={refresh} onRefresh={() => setRefresh(!refresh)}
          dark={dark} onTheme={() => { setDark(!dark); savePref('neko-theme', dark ? 'light' : 'dark'); }}
          locale={locale} onLanguage={() => { const next = translated ? 'en' : 'zh'; setLocale(next); savePref('neko-language', next); }} onLogout={logout} />
        <div className="p-4 lg:p-6 pb-24 lg:pb-6 max-w-7xl mx-auto">
          {loadError && <p className="mb-4 text-sm text-destructive" role="status">{translated ? '暂时无法刷新数据。' : 'Live data is temporarily unavailable.'}</p>}
          {tab === 'overview' ? <div className="space-y-6">
            <StatsCards data={summary} backendStatus={data?.status === 'ready' ? 'healthy' : 'unhealthy'}
              rate={refresh ? { download:data?.rate?.down ?? null, upload:data?.rate?.up ?? null } : undefined} />
            <TrendAndRankings data={data} summary={summary} hours={hours} onNavigate={navigate} locale={locale} />
            <p className="text-xs text-muted-foreground">
              {translated ? '连接数为采样计数；域名、规则与热门排行覆盖最近一小时。' : 'Connections are sampled; domain and rule counts and top lists cover the last hour.'}
            </p>
          </div> : tab === 'health' ? <Health data={data} locale={locale} /> :
            <Details key={tab} tab={tab} data={data} locale={locale} />}
        </div>
      </main>
    </div>
  </IntlProvider>;
}

createRoot(document.getElementById('root')).render(<App />);
