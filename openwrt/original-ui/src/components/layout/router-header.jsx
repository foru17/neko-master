// Router adapter for Neko Master's dashboard header. Upstream styling and assets are MIT licensed.
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Check, ChevronDown, Clock, Globe, LogOut, Moon, RefreshCw, Server, Sun, Radio } from 'lucide-react';

export function RouterHeader({ status, hours, onHours, refresh, onRefresh, dark, onTheme, onLanguage, onLogout, locale }) {
  const dashboard = useTranslations('dashboard');
  const healthy = status === 'ready';
  const statusClass = healthy
    ? 'border-green-500/30 text-green-600 bg-green-50/50 dark:bg-green-500/15 dark:text-green-400'
    : 'border-amber-500/30 text-amber-700 bg-amber-50 dark:bg-amber-500/15 dark:text-amber-300';
  const language = locale === 'zh' ? 'English' : '切换至简体中文';
  const caption = locale === 'zh' ? '全局时间范围' : 'Global time range';
  return <header className="sticky top-0 z-40 border-b border-border/40 bg-background/80 backdrop-blur-md">
    <div className="flex items-center justify-between h-14 px-3 lg:px-6 gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <img className="lg:hidden size-8 rounded-lg shrink-0" src="/neko-lite/original/logo.png" alt="" width="32" height="32" />
        <span className="inline-flex items-center gap-1.5 min-w-0 text-sm"><Server className="w-4 h-4 shrink-0" /><span className="truncate">OpenClash</span></span>
        <Badge variant="outline" className={'hidden sm:inline-flex text-[10px] h-5 gap-1 px-1.5 ' + statusClass}>
          <Radio className="size-2" /> {healthy ? 'OpenClash' : dashboard('backendUnavailable')}
        </Badge>
      </div>
      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        <Button variant="ghost" size="icon" onClick={onRefresh} aria-pressed={refresh} aria-label={locale === 'zh' ? '自动刷新' : 'Auto refresh'}
          className={'size-9 rounded-full ' + (refresh ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground')}>
          <RefreshCw className="size-4" />
        </Button>
        <label className="relative inline-flex items-center rounded-2xl bg-muted/65 text-xs sm:text-sm">
          <Clock className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
          <select aria-label={caption} value={hours} onChange={(event) => onHours(Number(event.target.value))}
            className="appearance-none bg-transparent py-2 pl-7 pr-7 rounded-2xl cursor-pointer">
            <option value={0.5}>{locale === 'zh' ? '最近 30 分钟' : 'Last 30 min'}</option>
            <option value={1}>{locale === 'zh' ? '最近 1 小时' : 'Last hour'}</option>
            <option value={24}>{locale === 'zh' ? '最近 24h' : 'Last 24h'}</option>
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
        </label>
        <Button variant="ghost" size="icon" className="size-8 sm:size-9" aria-label={language} title={language} onClick={onLanguage}><Globe className="size-4" /></Button>
        <Button variant="ghost" size="icon" className="size-8 sm:size-9" aria-label={locale === 'zh' ? '深色模式' : 'Dark mode'} aria-pressed={dark} onClick={onTheme}>{dark ? <Moon className="size-4" /> : <Sun className="size-4" />}</Button>
        <Button variant="ghost" size="icon" className="hidden sm:inline-flex size-9 text-muted-foreground" aria-label={dashboard('logout')} onClick={onLogout}><LogOut className="size-4" /></Button>
      </div>
    </div>
  </header>;
}
