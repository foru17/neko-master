import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider, useTranslations } from 'use-intl';
import { QueryClient, QueryClientProvider, keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link2 } from 'lucide-react';
import '@fontsource-variable/geist';
import '@/app/globals.css';
import zh from '@/messages/zh.json';
import en from '@/messages/en.json';
import { Content } from '@/app/[locale]/dashboard/components/content';
import { RouterNavigation } from '@/components/layout/router-navigation';
import { RouterHeader } from '@/components/layout/router-header';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { dashboardData, detailData, resetRouterAPI } from '@/lib/router-api';

const route = 'http://' + location.hostname + '/cgi-bin/luci/admin/services/neko-lite';
const api = '/neko-lite/api/';
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { gcTime: 60_000, staleTime: 8_000, retry: false, refetchOnWindowFocus: false },
  },
});
const minutesByPreset = { '5m': 5, '30m': 30, '1h': 60, '24h': 24 * 60, '7d': 7 * 1440, '30d': 30 * 1440, '60d': 60 * 1440, '90d': 90 * 1440 };
const minuteMs = 60_000;
const dayMs = 1440 * minuteMs;

function selectedRange(end, preset, customRange, retentionDays) {
  const retainedSince = end - retentionDays * dayMs;
  if (preset === 'custom') {
    if (Date.parse(customRange.end) < retainedSince) return customRange;
    return { ...customRange, start: new Date(Math.max(retainedSince, Date.parse(customRange.start))).toISOString() };
  }
  const start = new Date(end);
  if (preset === 'today') start.setHours(0, 0, 0, 0);
  else start.setTime(end - minutesByPreset[preset] * minuteMs);
  return {
    start: new Date(Math.max(start.getTime(), retainedSince)).toISOString(),
    end: new Date(end).toISOString(),
  };
}

function pref(name, fallback) {
  try { return localStorage.getItem(name) ?? fallback; } catch { return fallback; }
}

function savePref(name, value) {
  try { localStorage.setItem(name, value); } catch {}
}

function Dashboard({ tab, snapshot, range, preset, refresh, onNavigate, locale }) {
  const t = useTranslations('router');
  const details = useQuery({
    queryKey: ['router-details', range],
    queryFn: () => detailData(range),
    placeholderData: keepPreviousData,
  });
  const summary = useMemo(() => dashboardData(details.data, snapshot, range), [details.data, snapshot, range]);
  const coverage = details.data?.since;
  const limited = !!details.data?.partial || !!coverage && coverage * 1000 > Date.parse(range.start) + 60_000;
  return <>
    {(snapshot.storageStatus === 'unavailable' || details.data?.archiveUnavailable) &&
      <p className="mb-3 text-sm text-destructive" role="status">{t('storageUnavailable')}</p>}
    {details.data?.historyBefore && <p className="mb-3 text-xs text-muted-foreground">{t('hourlyArchive')}</p>}
    {limited && <p className="mb-3 text-xs text-muted-foreground" role="status">
      {details.data.partial
        ? t('samplingLimit')
        : t('coverage', { date: new Date(coverage * 1000).toLocaleString(locale) })}
    </p>}
    {details.isError && <p className="mb-3 text-sm text-destructive" role="status">
      {t('detailUnavailable')}
    </p>}
    <Content activeTab={tab} data={details.data || tab === 'overview' ? summary : null}
      countryData={summary.countryStats} error={null} timeRange={range} timePreset={preset}
      autoRefresh={refresh} activeBackendId={1} backendStatus={snapshot?.status === 'ready' ? 'healthy' : 'unhealthy'}
      liveRate={{ download: snapshot.rate?.down ?? null, upload: snapshot.rate?.up ?? null }}
      onNavigate={onNavigate} />
  </>;
}

function App() {
  const [locale, setLocale] = useState(() => pref('neko-language', 'zh') === 'en' ? 'en' : 'zh');
  const [dark, setDark] = useState(() => pref('neko-theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') === 'dark');
  const [mode, setMode] = useState('loading');
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [tab, setTab] = useState('overview');
  const [period, setPeriod] = useState({ preset: '24h', custom: null });
  const end = Math.floor((data?.updated ? data.updated * 1000 : Date.now()) / minuteMs) * minuteMs;
  const retentionDays = data?.retentionDays || 1;
  const range = useMemo(() => selectedRange(end, period.preset, period.custom, retentionDays), [end, period, retentionDays]);
  const retainedSince = useMemo(() => new Date(end - retentionDays * dayMs), [end, retentionDays]);
  const [refresh, setRefresh] = useState(true);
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
        queryClient.clear();
        resetRouterAPI();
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
    let lastDetails = Date.now();
    const id = setInterval(async () => {
      if (document.hidden || running)
        return;
      running = true;
      await load(stop.signal);
      if (!stop.signal.aborted && Date.now() - lastDetails > 15_000) {
        lastDetails = Date.now();
        void queryClient.invalidateQueries({
          predicate: ({ queryKey }) => !['gatewayProviders', 'gatewayProxies', 'backendHealthHistory'].includes(queryKey[0])
            && queryKey[1] !== 'gateway',
        });
      }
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
    if (result?.ok) {
      setMode('login');
      queryClient.clear();
      resetRouterAPI();
    }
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
        <RouterHeader status={data?.status} range={range} retainedSince={retainedSince} retentionDays={retentionDays}
          onRangeChange={(custom, preset) => setPeriod({ preset, custom })} refresh={refresh} onRefresh={() => setRefresh(!refresh)}
          dark={dark} onTheme={() => { setDark(!dark); savePref('neko-theme', dark ? 'light' : 'dark'); }}
          locale={locale} onLanguage={() => { const next = translated ? 'en' : 'zh'; setLocale(next); savePref('neko-language', next); }} onLogout={logout} />
        <div className="p-4 lg:p-6 pb-24 lg:pb-6 max-w-7xl mx-auto">
          {loadError && <p className="mb-4 text-sm text-destructive" role="status">{translated ? '暂时无法刷新数据。' : 'Live data is temporarily unavailable.'}</p>}
          <Dashboard tab={tab} snapshot={data} range={range} preset={period.preset} refresh={refresh} onNavigate={navigate} locale={locale} />
        </div>
      </main>
    </div>
  </IntlProvider>;
}

createRoot(document.getElementById('root')).render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
