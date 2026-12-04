// Neko Master's desktop and mobile Navigation presentation, adapted to the router's single data source.
import { useTranslations } from 'use-intl';
import { LayoutDashboard, Globe, MapPin, Server, Route, Settings, Info, Smartphone, HeartPulse } from 'lucide-react';
import { cn } from '@/lib/utils';

export const tabs = [
  ['overview', LayoutDashboard], ['rules', Route], ['domains', Globe], ['countries', MapPin],
  ['proxies', Server], ['devices', Smartphone], ['health', HeartPulse],
];

export function RouterNavigation({ active, onNavigate, ready, settingsURL }) {
  const nav = useTranslations('nav');
  const header = useTranslations('header');
  const about = useTranslations('about');
  return <>
    <aside className="hidden lg:flex flex-col w-64 shrink-0 h-screen sticky top-0 border-r border-border/40 bg-background/80 backdrop-blur-md">
      <div className="flex items-start gap-3 p-6 border-b border-border/40">
        <div className="w-14 h-14 rounded-xl shrink-0 flex items-center justify-center overflow-hidden">
          <img src="/neko-lite/original/logo.png" alt="" width="56" height="56" className="w-full h-full object-cover" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <span className="font-bold text-xl leading-tight whitespace-nowrap">{header('title')}</span>
            <span className={cn('rounded-full size-2.5 shrink-0 ring-4', ready ? 'bg-emerald-500 ring-emerald-500/15' : 'bg-amber-500 ring-amber-500/15')} aria-hidden="true" />
          </div>
          <p className="text-xs leading-4 text-muted-foreground/75 min-h-8 mt-0.5">{header('subtitle')}</p>
        </div>
      </div>
      <nav className="flex-1 p-4 space-y-1" aria-label={nav('overview')}>
        {tabs.map(([id, Icon]) => <button key={id} onClick={() => onNavigate(id)} aria-current={active === id ? 'page' : undefined}
          className={cn('w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all',
            active === id ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-secondary hover:text-foreground')}>
          <Icon className="size-5 shrink-0" />{nav(id)}
        </button>)}
      </nav>
      <div className="p-4 border-t border-border/40 space-y-1">
        <a href="https://github.com/foru17/neko-master" target="_blank" rel="noreferrer"
          className="flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground">
          <Info className="size-5" />{about('title')}
        </a>
        <a href={settingsURL} target="_blank" rel="noopener"
          className="flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground">
          <Settings className="size-5" />{nav('settings')}
        </a>
      </div>
    </aside>
    <nav className="lg:hidden fixed bottom-0 left-0 right-0 z-50 border-t border-border/40 bg-background/90 backdrop-blur-md" aria-label={nav('overview')}>
      <div className="h-16 overflow-x-auto overscroll-x-contain [scrollbar-width:none]">
        <div className="flex items-center h-full min-w-full px-1">
          {tabs.map(([id, Icon]) => <button key={id} onClick={() => onNavigate(id)} aria-current={active === id ? 'page' : undefined}
            className={cn('min-w-[20%] shrink-0 flex flex-col items-center justify-center gap-1 px-2 py-2 rounded-lg',
              active === id ? 'text-primary' : 'text-muted-foreground')}>
            <Icon className="size-5" /><span className="text-[10px]">{nav(id)}</span>
          </button>)}
          <a href={settingsURL} target="_blank" rel="noopener" className="min-w-[20%] shrink-0 flex flex-col items-center gap-1 text-muted-foreground">
            <Settings className="size-5" /><span className="text-[10px]">{nav('settings')}</span>
          </a>
        </div>
      </div>
    </nav>
  </>;
}
