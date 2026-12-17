import React, { useState } from 'react';
import {
  Activity,
  BarChart3,
  CheckSquare,
  Compass,
  FileBarChart2,
  Film,
  GitCompare,
  LayoutDashboard,
  Link2,
  Menu,
  PlaySquare,
  Search,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type { AppPageId } from '../types/domain.ts';

export interface NavItem {
  id: AppPageId;
  label: string;
  group: 'Core' | 'Channel' | 'Video Lab' | 'Growth' | 'System';
  icon: React.ComponentType<{ className?: string }>;
}

export const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', group: 'Core', icon: LayoutDashboard },
  { id: 'connect-youtube', label: 'Connect YouTube', group: 'Channel', icon: Link2 },
  { id: 'channel-overview', label: 'Channel Overview', group: 'Channel', icon: Activity },
  { id: 'channel-audit', label: 'Channel Audit', group: 'Channel', icon: ShieldCheck },
  { id: 'my-videos', label: 'My Videos', group: 'Channel', icon: PlaySquare },
  { id: 'video-analyzer', label: 'Video Analyzer', group: 'Video Lab', icon: Upload },
  { id: 'check-next-video', label: 'Check Next Video', group: 'Video Lab', icon: CheckSquare },
  { id: 'comparison', label: 'Old vs New Comparison', group: 'Video Lab', icon: GitCompare },
  { id: 'audience-intelligence', label: 'Audience Intelligence', group: 'Growth', icon: BarChart3 },
  { id: 'seo-studio', label: 'SEO Studio', group: 'Growth', icon: Search },
  { id: 'next-video-planner', label: 'Next Video Planner', group: 'Growth', icon: Compass },
  { id: 'reports', label: 'Reports', group: 'System', icon: FileBarChart2 },
  { id: 'settings', label: 'Settings', group: 'System', icon: SettingsIcon },
];

const NAV_GROUPS: Array<NavItem['group']> = ['Core', 'Channel', 'Video Lab', 'Growth', 'System'];

interface LayoutProps {
  activePage: AppPageId;
  onNavigate: (page: AppPageId) => void;
  storageMode: 'firestore' | 'indexeddb';
  youtubeConnected: boolean;
  children: React.ReactNode;
}

export function Layout({
  activePage,
  onNavigate,
  storageMode,
  youtubeConnected,
  children,
}: LayoutProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const currentItem = NAV_ITEMS.find((i) => i.id === activePage) || NAV_ITEMS[0];

  const handleSelectPage = (page: AppPageId) => {
    onNavigate(page);
    setDrawerOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#070B14] text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 border-r border-slate-800/80 bg-[#0A1020]">
        <div className="h-16 px-5 flex items-center gap-3 border-b border-slate-800/80">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-blue-600 to-purple-600 flex items-center justify-center shrink-0">
            <Film className="w-4 h-4 text-white" aria-hidden="true" />
          </div>
          <span className="font-display font-bold text-base tracking-tight text-slate-100 whitespace-nowrap">
            NOVA YOUTUBE AI
          </span>
        </div>

        <nav aria-label="Primary Sidebar Navigation" className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {NAV_GROUPS.map((group) => (
            <div key={group}>
              <div className="px-3 mb-1.5 text-xs font-medium text-slate-500">{group}</div>
              <div className="space-y-0.5">
                {NAV_ITEMS.filter((item) => item.group === group).map((item) => {
                  const Icon = item.icon;
                  const active = item.id === activePage;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectPage(item.id)}
                      aria-current={active ? 'page' : undefined}
                      className={`w-full min-h-[40px] px-3 py-2 rounded-lg flex items-center gap-2.5 text-sm font-medium transition-colors text-left ${
                        active
                          ? 'bg-blue-600/15 text-blue-400 border border-blue-500/25'
                          : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50 border border-transparent'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="p-4 border-t border-slate-800/80 text-xs text-slate-400 space-y-1">
          <div className="flex items-center justify-between">
            <span>Storage</span>
            <span className="font-mono-tabular text-slate-200">
              {storageMode === 'firestore' ? 'Firestore' : 'IndexedDB'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>YouTube</span>
            <span className={youtubeConnected ? 'text-emerald-400' : 'text-amber-400'}>
              {youtubeConnected ? 'Connected' : 'Not linked'}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Mobile Navigation"
            className="relative w-72 max-w-[85vw] bg-[#0A1020] border-r border-slate-800 h-full flex flex-col z-10"
          >
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-blue-600 to-purple-600 flex items-center justify-center">
                  <Film className="w-4 h-4 text-white" aria-hidden="true" />
                </div>
                <span className="font-display font-bold text-sm text-slate-100 whitespace-nowrap">
                  NOVA YOUTUBE AI
                </span>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <nav aria-label="Mobile Drawer Navigation" className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
              {NAV_GROUPS.map((group) => (
                <div key={group}>
                  <div className="px-3 mb-1 text-xs font-medium text-slate-500">{group}</div>
                  <div className="space-y-1">
                    {NAV_ITEMS.filter((item) => item.group === group).map((item) => {
                      const Icon = item.icon;
                      const active = item.id === activePage;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleSelectPage(item.id)}
                          aria-current={active ? 'page' : undefined}
                          className={`w-full min-h-[44px] px-3 py-2.5 rounded-lg flex items-center gap-3 text-sm font-medium transition-colors text-left ${
                            active
                              ? 'bg-blue-600/20 text-blue-300 border border-blue-500/30'
                              : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
                          }`}
                        >
                          <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        {/* Top Bar Contract: 3 zones */}
        <header className="sticky top-0 z-30 h-14 lg:h-16 px-4 lg:px-8 border-b border-slate-800/80 bg-[#070B14]/90 backdrop-blur-md flex items-center justify-between gap-4">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden min-w-[44px] min-h-[44px] -ml-2 flex items-center justify-center rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/60 shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="font-display text-base lg:text-lg font-semibold text-slate-100 truncate">
              {currentItem.label}
            </h1>
          </div>

          <div className="hidden md:flex items-center gap-3 text-xs text-slate-400 whitespace-nowrap">
            <span>{storageMode === 'firestore' ? 'Firestore Sync' : 'Local IndexedDB'}</span>
            <span aria-hidden="true">·</span>
            <span className={youtubeConnected ? 'text-emerald-400' : 'text-amber-400'}>
              {youtubeConnected ? 'YouTube Linked' : 'YouTube Unlinked'}
            </span>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => handleSelectPage('video-analyzer')}
              className="min-h-[40px] lg:min-h-[40px] px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs lg:text-sm font-medium flex items-center gap-2 transition-colors whitespace-nowrap"
            >
              <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Analyze Video</span>
            </button>
          </div>
        </header>

        <main className="flex-1 px-4 py-5 pb-24 lg:px-8 lg:py-7 lg:pb-10 max-w-7xl w-full mx-auto">
          {children}
        </main>

        {/* Mobile Bottom Thumb-Zone Bar (<= 56px tall so header + footer <= 15% of 851px Moto G85 viewport) */}
        <nav
          aria-label="Mobile Quick Navigation"
          className="lg:hidden fixed bottom-0 left-0 right-0 z-30 h-14 pb-safe bg-[#0A1020]/95 backdrop-blur-md border-t border-slate-800 grid grid-cols-4"
        >
          {(
            [
              { id: 'dashboard', label: 'Home', icon: LayoutDashboard },
              { id: 'video-analyzer', label: 'Analyze', icon: Upload },
              { id: 'my-videos', label: 'Videos', icon: PlaySquare },
              { id: 'reports', label: 'Reports', icon: FileBarChart2 },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activePage === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleSelectPage(tab.id)}
                className={`flex flex-col items-center justify-center min-h-[44px] text-[11px] font-medium transition-colors ${
                  active ? 'text-blue-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="w-5 h-5" aria-hidden="true" />
                <span className="mt-0.5 leading-none">{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
