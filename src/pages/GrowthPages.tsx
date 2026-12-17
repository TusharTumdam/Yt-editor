import { useState } from 'react';
import { Compass, RefreshCw, Sparkles } from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BlockedStateCard, EmptyStateCard } from '../components/StatusPrimitives.tsx';
import type { YouTubeConnectionState } from '../hooks/useCreatorStore.ts';
import { sanitizeId } from '../lib/validators.ts';
import { getActiveOwnerId, saveRecord } from '../services/db/repository.ts';
import { youtubeFetch } from '../services/youtubeSession.ts';
import type {
  AppPageId,
  ImprovementHistory,
  SupportedLanguage,
  TargetRegion,
  UserSettings,
  Video,
  VideoFormat,
} from '../types/domain.ts';

interface AudiencePageProps {
  ytStatus: YouTubeConnectionState;
  onNavigate: (page: AppPageId) => void;
}

export function AudienceIntelligencePage({ ytStatus, onNavigate }: AudiencePageProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analytics, setAnalytics] = useState<{
    startDate: string;
    endDate: string;
    dailyRows: Array<{
      date: string;
      views: number;
      estimatedMinutesWatched: number;
      averageViewDurationSeconds: number;
      averageViewPercentage: number;
    }>;
    trafficSources: Array<{ source: string; views: number; estimatedMinutesWatched: number }>;
    limitations: string[];
  } | null>(null);

  const handleLoadAnalytics = async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await youtubeFetch('/api/youtube/analytics');
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to retrieve YouTube Analytics.');
      }
      setAnalytics(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Analytics query failed.');
    } finally {
      setLoading(false);
    }
  };

  if (!ytStatus.connected) {
    return (
      <BlockedStateCard
        title="Audience Intelligence Blocked"
        reason="Audience retention, watch time, and traffic sources require an authenticated YouTube Analytics API session."
        missingItems={ytStatus.configured ? undefined : ytStatus.missingVars}
        actionLabel="Connect YouTube Channel"
        onAction={() => onNavigate('connect-youtube')}
      />
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-slate-400">
          28-day YouTube Analytics API v2 (channel==MINE)
        </div>
        <button
          type="button"
          onClick={handleLoadAnalytics}
          disabled={loading}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium inline-flex items-center gap-2"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{loading ? 'Querying Analytics...' : 'Fetch Live Analytics'}</span>
        </button>
      </div>

      {error && (
        <BlockedStateCard
          title="YouTube Analytics Request Blocked or Failed"
          reason={error}
        />
      )}

      {!analytics ? (
        <EmptyStateCard
          title="Ready to fetch authorized channel analytics"
          description="Query the last 28 days of daily views, watch minutes, retention percentage, and traffic source breakdown."
          actionLabel="Load 28-Day Analytics"
          onAction={handleLoadAnalytics}
        />
      ) : (
        <div className="space-y-5">
          <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6">
            <h2 className="font-display text-base font-semibold text-slate-100 mb-3">
              Daily Views ({analytics.startDate} to {analytics.endDate})
            </h2>
            {analytics.dailyRows.length === 0 ? (
              <p className="text-sm text-slate-400">No daily analytics rows returned for this date window.</p>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={analytics.dailyRows} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                    <XAxis dataKey="date" stroke="#94A3B8" fontSize={11} />
                    <YAxis stroke="#94A3B8" fontSize={11} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#0A1020',
                        borderColor: '#1E293B',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                    />
                    <Area type="monotone" dataKey="views" stroke="#3B82F6" fill="#3B82F6" fillOpacity={0.2} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-3">
            <h3 className="font-display text-base font-semibold text-slate-100">Traffic Sources</h3>
            {analytics.trafficSources.length === 0 ? (
              <p className="text-sm text-slate-400">No traffic source rows available.</p>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {analytics.trafficSources.map((src) => (
                  <div key={src.source} className="py-2.5 flex items-center justify-between text-sm">
                    <span className="text-slate-200 font-mono-tabular">{src.source}</span>
                    <span className="text-slate-400 font-mono-tabular">
                      {src.views.toLocaleString()} views · {src.estimatedMinutesWatched.toLocaleString()} min
                    </span>
                  </div>
                ))}
              </div>
            )}
            {analytics.limitations.length > 0 && (
              <div className="pt-2 border-t border-slate-800 text-xs text-amber-300/90 space-y-1">
                {analytics.limitations.map((l, i) => (
                  <div key={i}>Limitation: {l}</div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function SeoStudioPage({ settings }: { settings: UserSettings }) {
  const [topic, setTopic] = useState('');
  const [existingTitle, setExistingTitle] = useState('');
  const [format, setFormat] = useState<VideoFormat>(
    settings.defaultFormat === 'shorts' ? 'shorts' : 'long'
  );
  const [language, setLanguage] = useState<SupportedLanguage>(settings.preferredLanguage);
  const [targetRegion, setTargetRegion] = useState<TargetRegion>(settings.targetAudience);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seoResult, setSeoResult] = useState<{
    titleOptions: string[];
    hookScripts: string[];
    descriptionTemplate: string;
    tags: string[];
    regionalNotes: string;
  } | null>(null);

  const handleGenerateSeo = async () => {
    if (!topic.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const resp = await youtubeFetch('/api/seo/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, existingTitle, format, language, targetRegion }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'SEO generation failed.');
      }
      setSeoResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'SEO generation failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <h2 className="font-display text-base font-semibold text-slate-100">
          Multilingual SEO & Hook Studio (English / Hindi / Hinglish)
        </h2>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Video Topic</label>
            <input
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="e.g., Best budget 5G phone camera test in India"
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Current Draft Title (Optional)
            </label>
            <input
              type="text"
              value={existingTitle}
              onChange={(e) => setExistingTitle(e.target.value)}
              placeholder="Draft title to improve..."
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <select
            value={format}
            onChange={(e) => setFormat(e.target.value as VideoFormat)}
            className="min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
          >
            <option value="long">Long-form Video</option>
            <option value="shorts">YouTube Shorts (&le;60s)</option>
          </select>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as SupportedLanguage)}
            className="min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
          >
            <option value="en">English</option>
            <option value="hi">Hindi</option>
            <option value="hinglish">Hinglish</option>
          </select>
          <select
            value={targetRegion}
            onChange={(e) => setTargetRegion(e.target.value as TargetRegion)}
            className="min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
          >
            <option value="IN">India</option>
            <option value="US">USA</option>
            <option value="BOTH">India + USA</option>
          </select>
        </div>

        <button
          type="button"
          onClick={handleGenerateSeo}
          disabled={loading || !topic.trim()}
          className="min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-45 text-white text-sm font-medium inline-flex items-center gap-2"
        >
          <Sparkles className="w-4 h-4" aria-hidden="true" />
          <span>{loading ? 'Generating SEO Package...' : 'Generate Titles, Hooks & Tags'}</span>
        </button>

        {error && (
          <div role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm text-amber-200">
            {error}
          </div>
        )}
      </section>

      {seoResult && (
        <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 mb-2">Recommended Titles</h3>
            <ul className="space-y-1.5 text-sm text-slate-200 list-disc pl-5">
              {seoResult.titleOptions.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-100 mb-2">Opening 3-Second Hooks</h3>
            <ul className="space-y-1.5 text-sm text-blue-300 list-disc pl-5">
              {seoResult.hookScripts.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-100 mb-1.5">Description Template</h3>
            <pre className="whitespace-pre-wrap text-xs text-slate-300 bg-[#070B14] border border-slate-800 rounded-lg p-3.5">
              {seoResult.descriptionTemplate}
            </pre>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-100 mb-1">Tags</h3>
            <p className="text-xs text-slate-400 font-mono-tabular">{seoResult.tags.join(' · ')}</p>
          </div>
          <div className="text-xs text-slate-300 border-t border-slate-800 pt-3">
            Regional Guidance: {seoResult.regionalNotes}
          </div>
        </section>
      )}
    </div>
  );
}

export function NextVideoPlannerPage({
  videos,
  improvements,
  onRefreshDb,
  onNavigate,
}: {
  videos: Video[];
  improvements: ImprovementHistory[];
  onRefreshDb: () => Promise<void>;
  onNavigate: (page: AppPageId) => void;
}) {
  const [actionTitle, setActionTitle] = useState('');
  const [category, setCategory] = useState('HOOK');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const handleAddAction = async () => {
    if (!actionTitle.trim() || videos.length === 0) return;
    setSaving(true);
    try {
      const now = new Date().toISOString();
      await saveRecord('improvement_history', {
        id: sanitizeId('imp'),
        ownerId: getActiveOwnerId(),
        videoId: videos[0].id,
        version: 1,
        actionTitle: actionTitle.trim().slice(0, 200),
        category,
        status: 'OPEN',
        notes: notes.trim().slice(0, 1000),
        createdAt: now,
        updatedAt: now,
      });
      setActionTitle('');
      setNotes('');
      await onRefreshDb();
    } finally {
      setSaving(false);
    }
  };

  if (videos.length === 0 && improvements.length === 0) {
    return (
      <EmptyStateCard
        title="No video strategy tasks yet"
        description="Analyze a video or sync your YouTube channel first so NOVA YOUTUBE AI can anchor next-video improvements to real history."
        actionLabel="Analyze First Video"
        onAction={() => onNavigate('video-analyzer')}
      />
    );
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {videos.length > 0 && (
        <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Add Action to Next Video Plan
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              type="text"
              value={actionTitle}
              onChange={(e) => setActionTitle(e.target.value)}
              placeholder="e.g., Cut 4-second intro greeting"
              className="sm:col-span-2 min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500"
            />
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              <option value="HOOK">HOOK</option>
              <option value="PACING">PACING</option>
              <option value="DIALOGUE">DIALOGUE</option>
              <option value="AUDIO">AUDIO</option>
              <option value="SUBTITLES">SUBTITLES</option>
              <option value="SEO">SEO</option>
            </select>
          </div>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Implementation notes for filming/editing..."
            className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500"
          />
          <button
            type="button"
            onClick={handleAddAction}
            disabled={saving || !actionTitle.trim()}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-45 text-white text-sm font-medium inline-flex items-center gap-2"
          >
            <Compass className="w-4 h-4" aria-hidden="true" />
            <span>{saving ? 'Saving...' : 'Add to Strategy Queue'}</span>
          </button>
        </section>
      )}

      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-3">
        <h3 className="font-display text-base font-semibold text-slate-100">
          Improvement Strategy Queue
        </h3>
        <div className="divide-y divide-slate-800/80">
          {improvements.map((imp) => (
            <div key={imp.id} className="py-3 flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-slate-100">{imp.actionTitle}</div>
                <div className="text-xs text-slate-400 mt-0.5">
                  {imp.category} · v{imp.version} {imp.notes ? `· ${imp.notes}` : ''}
                </div>
              </div>
              <span className="text-xs font-mono-tabular text-blue-400 shrink-0">{imp.status}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
