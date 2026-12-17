import { ArrowRight, BarChart2, FileText, Film, Link2, Sparkles } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { EmptyStateCard, StatusIndicator } from '../components/StatusPrimitives.tsx';
import type { YouTubeConnectionState } from '../hooks/useCreatorStore.ts';
import type {
  AppPageId,
  Channel,
  Report,
  SystemHealthStatus,
  Video,
  VideoAnalysis,
} from '../types/domain.ts';

interface DashboardPageProps {
  health: SystemHealthStatus | null;
  ytStatus: YouTubeConnectionState;
  storageMode: 'firestore' | 'indexeddb';
  channels: Channel[];
  videos: Video[];
  analyses: VideoAnalysis[];
  reports: Report[];
  loading: boolean;
  onNavigate: (page: AppPageId) => void;
}

export function DashboardPage({
  health,
  ytStatus,
  storageMode,
  channels,
  videos,
  analyses,
  reports,
  loading,
  onNavigate,
}: DashboardPageProps) {
  const analyzedItems = analyses.filter((a) => a.status === 'ANALYZED');
  const scoredChartData = analyzedItems
    .slice(0, 8)
    .reverse()
    .map((a) => {
      const vid = videos.find((v) => v.id === a.videoId);
      return {
        name: (vid?.title || a.videoId).slice(0, 16),
        score: typeof a.overallScore === 'number' ? a.overallScore : 0,
        hook: a.hookStrength?.score ?? 0,
        pacing: a.pacingAnalysis?.score ?? 0,
      };
    });

  return (
    <div className="space-y-6">
      {/* Primary KPI Row */}
      <section aria-label="Workspace Summary" className="grid grid-cols-2 lg:grid-cols-4 gap-3 lg:gap-4">
        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-4 lg:p-5">
          <div className="text-xs font-medium text-slate-400">Connected Channels</div>
          <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
            {loading ? '—' : channels.length}
          </div>
          <div className="mt-2">
            <StatusIndicator
              status={ytStatus.connected ? 'CONNECTED' : ytStatus.configured ? 'DISCONNECTED' : 'BLOCKED'}
              label={ytStatus.connected ? 'YouTube Live' : ytStatus.configured ? 'Ready to Link' : 'BLOCKED'}
            />
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-4 lg:p-5">
          <div className="text-xs font-medium text-slate-400">Videos Tracked</div>
          <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
            {loading ? '—' : videos.length}
          </div>
          <div className="mt-2 text-xs text-slate-400 tabular-nums">
            {videos.filter((v) => v.format === 'shorts').length} Shorts ·{' '}
            {videos.filter((v) => v.format === 'long').length} Long
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-4 lg:p-5">
          <div className="text-xs font-medium text-slate-400">AI Analyses</div>
          <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
            {loading ? '—' : analyzedItems.length}
          </div>
          <div className="mt-2">
            <StatusIndicator
              status={health?.integrations.gemini.status || 'BLOCKED'}
              label={health?.integrations.gemini.configured ? 'Gemini Ready' : 'API Key Missing'}
            />
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-4 lg:p-5">
          <div className="text-xs font-medium text-slate-400">Exportable Reports</div>
          <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
            {loading ? '—' : reports.length}
          </div>
          <div className="mt-2 text-xs text-slate-400">
            {storageMode === 'firestore' ? 'Firestore Cloud' : 'Local IndexedDB'}
          </div>
        </div>
      </section>

      {/* Main Split: Action Hub + Real Chart or Honest Empty State */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6">
          <div className="flex items-center justify-between gap-4 mb-4">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                Video Quality Progression
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Measured strictly from completed AI video analyses
              </p>
            </div>
            <BarChart2 className="w-5 h-5 text-blue-400 shrink-0" aria-hidden="true" />
          </div>

          {scoredChartData.length === 0 ? (
            <EmptyStateCard
              title="No analyzed videos yet"
              description="Upload an MP4 or MOV draft in Video Analyzer to generate evidence-backed scene, hook, pacing, and dialogue scores."
              actionLabel="Upload & Analyze First Video"
              onAction={() => onNavigate('video-analyzer')}
            />
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={scoredChartData} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                  <XAxis dataKey="name" stroke="#94A3B8" fontSize={11} />
                  <YAxis domain={[0, 100]} stroke="#94A3B8" fontSize={11} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0A1020',
                      borderColor: '#1E293B',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="score" name="Overall" fill="#3B82F6" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="hook" name="Hook" fill="#8B5CF6" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Integration Readiness & Quick Actions */}
        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 flex flex-col justify-between gap-5">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Platform Readiness
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Live backend integration checks
            </p>

            <div className="mt-4 divide-y divide-slate-800/80">
              <div className="py-3 flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-medium text-slate-200">Gemini Video Engine</div>
                  <div className="text-xs text-slate-400">
                    {health?.integrations.gemini.model || 'gemini-4-hydrogen'}
                  </div>
                </div>
                <StatusIndicator status={health?.integrations.gemini.status || 'BLOCKED'} />
              </div>

              <div className="py-3 flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-medium text-slate-200">YouTube OAuth 2.0</div>
                  <div className="text-xs text-slate-400">
                    {ytStatus.configured
                      ? ytStatus.connected
                        ? 'Channel linked'
                        : 'Credentials ready'
                      : 'Missing OAuth client ID/secret'}
                  </div>
                </div>
                <StatusIndicator
                  status={
                    ytStatus.connected
                      ? 'CONNECTED'
                      : ytStatus.configured
                        ? 'DISCONNECTED'
                        : 'BLOCKED'
                  }
                />
              </div>

              <div className="py-3 flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-medium text-slate-200">Persistence Layer</div>
                  <div className="text-xs text-slate-400">
                    {storageMode === 'firestore'
                      ? 'Cloud Firestore (Verified Auth)'
                      : 'IndexedDB Local Fallback'}
                  </div>
                </div>
                <StatusIndicator
                  status={storageMode === 'firestore' ? 'READY' : 'FALLBACK_INDEXEDDB'}
                  label={storageMode === 'firestore' ? 'Firestore' : 'Local DB'}
                />
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => onNavigate('connect-youtube')}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-lg border border-slate-700 hover:border-blue-500/60 bg-[#131C31] text-slate-100 text-sm font-medium flex items-center justify-between transition-colors"
            >
              <span className="flex items-center gap-2">
                <Link2 className="w-4 h-4 text-blue-400" aria-hidden="true" />
                <span>Configure YouTube Channel</span>
              </span>
              <ArrowRight className="w-4 h-4 text-slate-400" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => onNavigate('video-analyzer')}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium flex items-center justify-between transition-colors"
            >
              <span className="flex items-center gap-2">
                <Sparkles className="w-4 h-4" aria-hidden="true" />
                <span>Analyze Draft MP4 / MOV</span>
              </span>
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* Recent Activity */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6">
        <div className="flex items-center justify-between gap-4 mb-4">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Recent Videos & Reports
          </h2>
          {reports.length > 0 && (
            <button
              type="button"
              onClick={() => onNavigate('reports')}
              className="text-xs font-medium text-blue-400 hover:text-blue-300 min-h-[36px] px-2"
            >
              View all reports
            </button>
          )}
        </div>

        {videos.length === 0 ? (
          <div className="text-sm text-slate-400 py-4">
            No uploaded drafts or synced YouTube videos recorded yet. Connect your channel or upload a video in Video Analyzer to begin.
          </div>
        ) : (
          <div className="divide-y divide-slate-800/80">
            {videos.slice(0, 5).map((v) => (
              <div
                key={v.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-slate-800/80 flex items-center justify-center shrink-0 text-blue-400">
                    {v.source === 'upload' ? (
                      <Film className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <FileText className="w-4 h-4" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-100 truncate">{v.title}</div>
                    <div className="text-xs text-slate-400 font-mono-tabular">
                      {v.source === 'youtube' ? 'YouTube' : 'Draft Upload'} · {v.format} ·{' '}
                      {Math.round(v.durationSeconds)}s · {v.language}
                    </div>
                  </div>
                </div>
                <StatusIndicator status={v.uploadStatus} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
