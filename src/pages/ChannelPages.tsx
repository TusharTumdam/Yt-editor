import { useState } from 'react';
import { Play, RefreshCw, Search, ShieldCheck, Users, Video as VideoIcon } from 'lucide-react';
import { BlockedStateCard, EmptyStateCard, StatusIndicator } from '../components/StatusPrimitives.tsx';
import type { YouTubeConnectionState } from '../hooks/useCreatorStore.ts';
import { sanitizeId } from '../lib/validators.ts';
import { getActiveOwnerId, saveRecord } from '../services/db/repository.ts';
import { youtubeFetch } from '../services/youtubeSession.ts';
import type { AppPageId, Channel, ChannelAudit, Video } from '../types/domain.ts';

interface ChannelPagesProps {
  ytStatus: YouTubeConnectionState;
  channels: Channel[];
  videos: Video[];
  audits: ChannelAudit[];
  onRefreshDb: () => Promise<void>;
  onNavigate: (page: AppPageId) => void;
  onAnalyzeVideo?: (videoId: string) => void;
}

export function ChannelOverviewPage({
  ytStatus,
  channels,
  onRefreshDb,
  onNavigate,
}: ChannelPagesProps) {
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSyncChannel = async () => {
    setSyncing(true);
    setError(null);
    try {
      const resp = await youtubeFetch('/api/youtube/channel');
      const data = (await resp.json()) as {
        error?: string;
        channel?: {
          youtubeChannelId: string;
          title: string;
          handle?: string;
          description?: string;
          country?: string;
          thumbnailUrl?: string;
          subscriberCount: number;
          videoCount: number;
          viewCount: number;
        };
      };
      if (!resp.ok || !data.channel) {
        throw new Error(data.error || 'Failed to fetch channel info.');
      }
      const ownerId = getActiveOwnerId();
      const now = new Date().toISOString();
      await saveRecord('channels', {
        id: `ch_${data.channel.youtubeChannelId}`,
        ownerId,
        youtubeChannelId: data.channel.youtubeChannelId,
        title: (data.channel.title || 'Untitled Channel').slice(0, 150),
        handle: (data.channel.handle || '').slice(0, 100),
        description: (data.channel.description || '').slice(0, 2000),
        thumbnailUrl: (data.channel.thumbnailUrl || '').slice(0, 500),
        subscriberCount: Math.max(0, Math.trunc(Number(data.channel.subscriberCount) || 0)),
        videoCount: Math.max(0, Math.trunc(Number(data.channel.videoCount) || 0)),
        viewCount: Math.max(0, Math.trunc(Number(data.channel.viewCount) || 0)),
        country: (data.channel.country || '').slice(0, 16),
        createdAt: now,
        updatedAt: now,
      });
      await onRefreshDb();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Channel sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  if (!ytStatus.connected && channels.length === 0) {
    return (
      <BlockedStateCard
        title="YouTube Channel Not Connected"
        reason="Channel Overview displays real subscriber, video, and total view counts retrieved via the authenticated YouTube Data API v3. Connect your channel first."
        missingItems={ytStatus.configured ? undefined : ytStatus.missingVars}
        actionLabel="Go to Connect YouTube"
        onAction={() => onNavigate('connect-youtube')}
      />
    );
  }

  const ch = channels[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-slate-400">
          Retrieved from authenticated YouTube Data API v3
        </div>
        <button
          type="button"
          onClick={handleSyncChannel}
          disabled={syncing || !ytStatus.connected}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-medium inline-flex items-center gap-2"
        >
          <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{syncing ? 'Syncing...' : 'Refresh Channel Data'}</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {!ch ? (
        <EmptyStateCard
          title="Channel connected — ready to sync"
          description="Click Refresh Channel Data to retrieve your live YouTube channel statistics and persist them."
          actionLabel="Sync Channel Now"
          onAction={handleSyncChannel}
        />
      ) : (
        <div className="space-y-5">
          <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 flex flex-col sm:flex-row sm:items-center gap-4">
            {ch.thumbnailUrl ? (
              <img
                src={ch.thumbnailUrl}
                alt={ch.title}
                referrerPolicy="no-referrer"
                className="w-16 h-16 rounded-full object-cover border border-slate-700 shrink-0"
              />
            ) : (
              <div className="w-16 h-16 rounded-full bg-slate-800 flex items-center justify-center text-blue-400 shrink-0">
                <Users className="w-7 h-7" />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-xl font-bold text-slate-100 truncate">{ch.title}</h2>
              <div className="text-xs text-slate-400 mt-1 font-mono-tabular">
                {ch.handle || ch.youtubeChannelId} · Country: {ch.country || 'Not specified'} · Updated{' '}
                {new Date(ch.updatedAt).toLocaleDateString()}
              </div>
              {ch.description && (
                <p className="text-sm text-slate-300 mt-2 line-clamp-2">{ch.description}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5">
              <div className="text-xs text-slate-400">Subscribers</div>
              <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
                {ch.subscriberCount.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5">
              <div className="text-xs text-slate-400">Published Videos</div>
              <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
                {ch.videoCount.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5">
              <div className="text-xs text-slate-400">Total Channel Views</div>
              <div className="mt-2 font-mono-tabular text-2xl font-bold text-slate-100">
                {ch.viewCount.toLocaleString()}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function ChannelAuditPage({
  channels,
  videos,
  audits,
  onRefreshDb,
  onNavigate,
}: ChannelPagesProps) {
  const [running, setRunning] = useState(false);

  const ytVideos = videos.filter((v) => v.source === 'youtube');
  const ch = channels[0];

  const handleRunAudit = async () => {
    if (!ch) return;
    setRunning(true);
    try {
      const ownerId = getActiveOwnerId();
      const total = ytVideos.length;
      const shortsCount = ytVideos.filter((v) => v.format === 'shorts').length;
      const shortsRatio = total > 0 ? Math.round((shortsCount / total) * 100) / 100 : 0;
      const avgDuration =
        total > 0
          ? Math.round(ytVideos.reduce((s, v) => s + v.durationSeconds, 0) / total)
          : 0;

      const recommendations: string[] = [];
      const limitations: string[] = [];

      if (total === 0) {
        limitations.push('No YouTube videos synced yet; audit reflects channel metadata only.');
        recommendations.push('Sync your uploaded videos in My Videos before running a full content audit.');
      } else {
        const missingDesc = ytVideos.filter((v) => !v.description || v.description.length < 40).length;
        if (missingDesc > 0) {
          recommendations.push(
            `${missingDesc} of ${total} synced videos have short/missing descriptions (<40 chars). Add structured keyword summaries for India/USA discovery.`
          );
        }
        if (shortsRatio > 0.8) {
          recommendations.push(
            `${Math.round(shortsRatio * 100)}% of synced videos are Shorts. Test a companion 4–8 minute long-form video to deepen session watch time.`
          );
        } else if (shortsRatio < 0.2) {
          recommendations.push(
            `Only ${Math.round(shortsRatio * 100)}% of synced videos are Shorts. Repurpose high-retention hooks into <=60s Shorts funnels.`
          );
        }
      }

      limitations.push('Retention curves and CTR require YouTube Analytics API verification on Audience Intelligence.');

      const now = new Date().toISOString();
      const audit: ChannelAudit = {
        id: sanitizeId('aud'),
        ownerId,
        channelId: ch.id,
        status: 'COMPLETED',
        ...(total > 0 ? { overallHealthScore: Math.max(40, Math.min(95, 75 - recommendations.length * 8)) } : {}),
        shortsRatio,
        avgDurationSeconds: avgDuration,
        findingsCount: recommendations.length,
        summary:
          total > 0
            ? `Audited ${total} synced videos (${shortsCount} Shorts, ${total - shortsCount} Long-form; avg duration ${avgDuration}s).`
            : `Channel "${ch.title}" metadata audited; 0 videos synced yet.`,
        recommendations,
        limitations,
        createdAt: now,
        updatedAt: now,
      };
      await saveRecord('channel_audits', audit);
      await onRefreshDb();
    } finally {
      setRunning(false);
    }
  };

  if (!ch) {
    return (
      <BlockedStateCard
        title="Channel Audit Blocked"
        reason="Connect and sync your YouTube channel first so the audit can inspect real channel metadata and video records."
        actionLabel="Connect YouTube Channel"
        onAction={() => onNavigate('connect-youtube')}
      />
    );
  }

  const latest = audits[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-100">
            Channel Structural Audit — {ch.title}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Based strictly on {ytVideos.length} synced YouTube video(s)
          </p>
        </div>
        <button
          type="button"
          onClick={handleRunAudit}
          disabled={running}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium inline-flex items-center gap-2"
        >
          <ShieldCheck className="w-4 h-4" aria-hidden="true" />
          <span>{running ? 'Auditing...' : 'Run Channel Audit'}</span>
        </button>
      </div>

      {!latest ? (
        <EmptyStateCard
          title="No channel audit snapshots yet"
          description="Run an audit to measure your Shorts-to-Long ratio, average duration, and metadata gaps across your synced videos."
          actionLabel="Run First Audit"
          onAction={handleRunAudit}
        />
      ) : (
        <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusIndicator status={latest.status} />
            <span className="text-xs text-slate-400 font-mono-tabular">
              {new Date(latest.createdAt).toLocaleString()}
            </span>
          </div>
          <p className="text-sm text-slate-200">{latest.summary}</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <div className="p-3.5 rounded-lg bg-[#070B14] border border-slate-800">
              <div className="text-xs text-slate-400">Structural Score</div>
              <div className="mt-1 font-mono-tabular text-lg font-bold text-slate-100">
                {typeof latest.overallHealthScore === 'number' ? `${latest.overallHealthScore}/100` : 'Unavailable'}
              </div>
            </div>
            <div className="p-3.5 rounded-lg bg-[#070B14] border border-slate-800">
              <div className="text-xs text-slate-400">Shorts Share</div>
              <div className="mt-1 font-mono-tabular text-lg font-bold text-slate-100">
                {typeof latest.shortsRatio === 'number' ? `${Math.round(latest.shortsRatio * 100)}%` : '—'}
              </div>
            </div>
            <div className="p-3.5 rounded-lg bg-[#070B14] border border-slate-800">
              <div className="text-xs text-slate-400">Avg Duration</div>
              <div className="mt-1 font-mono-tabular text-lg font-bold text-slate-100">
                {typeof latest.avgDurationSeconds === 'number' ? `${latest.avgDurationSeconds}s` : '—'}
              </div>
            </div>
          </div>
          <div className="space-y-2 pt-2">
            <div className="text-xs font-medium text-slate-300">Recommendations</div>
            {latest.recommendations.length === 0 ? (
              <p className="text-sm text-slate-400">No structural metadata gaps detected.</p>
            ) : (
              <ul className="space-y-1.5 text-sm text-slate-300 list-disc pl-5">
                {latest.recommendations.map((r, idx) => (
                  <li key={idx}>{r}</li>
                ))}
              </ul>
            )}
          </div>
          {latest.limitations.length > 0 && (
            <div className="pt-2 border-t border-slate-800/80 text-xs text-amber-300/90 space-y-1">
              {latest.limitations.map((lim, i) => (
                <div key={i}>Limitation: {lim}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MyVideosPage({
  ytStatus,
  channels,
  videos,
  onRefreshDb,
  onNavigate,
  onAnalyzeVideo,
}: ChannelPagesProps) {
  const [syncing, setSyncing] = useState(false);
  const [filter, setFilter] = useState<'all' | 'shorts' | 'long' | 'youtube' | 'upload'>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleSyncVideos = async () => {
    setSyncing(true);
    setError(null);
    try {
      const resp = await youtubeFetch('/api/youtube/videos?maxResults=25');
      const data = (await resp.json()) as {
        error?: string;
        channelId?: string;
        videos?: Array<{
          youtubeVideoId: string;
          title: string;
          description: string;
          publishedAt: string;
          durationSeconds: number;
          format: 'shorts' | 'long';
          viewCount: number;
          likeCount: number;
          commentCount: number;
        }>;
      };
      if (!resp.ok || !data.videos) {
        throw new Error(data.error || 'Failed to retrieve YouTube videos.');
      }
      const ownerId = getActiveOwnerId();
      const now = new Date().toISOString();
      const resolvedChannelId =
        channels[0]?.id || (data.channelId ? `ch_${data.channelId}` : undefined);
      for (const item of data.videos) {
        await saveRecord('videos', {
          id: `yt_${item.youtubeVideoId}`,
          ownerId,
          ...(resolvedChannelId ? { channelId: resolvedChannelId } : {}),
          source: 'youtube',
          youtubeVideoId: item.youtubeVideoId,
          title: (item.title || item.youtubeVideoId || 'Untitled Video').slice(0, 200),
          description: (item.description || '').slice(0, 5000),
          durationSeconds: Math.max(0, Math.min(86400, Number(item.durationSeconds) || 0)),
          format: item.format,
          language: 'en',
          uploadStatus: 'UPLOADED',
          publishedAt: item.publishedAt,
          viewCount: Math.max(0, Math.trunc(item.viewCount || 0)),
          likeCount: Math.max(0, Math.trunc(item.likeCount || 0)),
          commentCount: Math.max(0, Math.trunc(item.commentCount || 0)),
          createdAt: now,
          updatedAt: now,
        });
      }
      await onRefreshDb();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Video sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  const filtered = videos.filter((v) => {
    if (filter === 'shorts' && v.format !== 'shorts') return false;
    if (filter === 'long' && v.format !== 'long') return false;
    if (filter === 'youtube' && v.source !== 'youtube') return false;
    if (filter === 'upload' && v.source !== 'upload') return false;
    if (search.trim() && !v.title.toLowerCase().includes(search.trim().toLowerCase())) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search videos by title..."
            className="w-full min-h-[44px] pl-9 pr-3 rounded-lg bg-[#0E1526] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleSyncVideos}
            disabled={syncing || !ytStatus.connected}
            className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-700 bg-[#131C31] hover:border-blue-500/60 disabled:opacity-50 text-sm font-medium text-slate-100 inline-flex items-center gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{syncing ? 'Syncing...' : 'Sync YouTube Videos'}</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('video-analyzer')}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium inline-flex items-center gap-2"
          >
            <VideoIcon className="w-4 h-4" aria-hidden="true" />
            <span>Upload Draft</span>
          </button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap gap-1.5 p-1 bg-[#0E1526] border border-slate-800 rounded-lg w-fit">
        {(
          [
            { id: 'all', label: 'All' },
            { id: 'shorts', label: 'Shorts' },
            { id: 'long', label: 'Long-form' },
            { id: 'youtube', label: 'YouTube' },
            { id: 'upload', label: 'Drafts' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`min-h-[38px] px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
              filter === tab.id
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyStateCard
          title="No videos match this view"
          description={
            ytStatus.connected
              ? 'Sync your published YouTube videos or upload an MP4/MOV draft to populate your library.'
              : 'Connect your YouTube channel or upload a local MP4/MOV draft video in Video Analyzer.'
          }
          actionLabel="Go to Video Analyzer"
          onAction={() => onNavigate('video-analyzer')}
        />
      ) : (
        <div className="rounded-xl border border-slate-800 bg-[#0E1526] overflow-hidden divide-y divide-slate-800/80">
          {filtered.map((v) => (
            <div
              key={v.id}
              className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-800/20"
            >
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-semibold text-slate-100 truncate">{v.title}</div>
                <div className="text-xs text-slate-400 font-mono-tabular">
                  {v.source === 'youtube' ? 'Published' : 'Local Draft'} · {v.format} ·{' '}
                  {Math.round(v.durationSeconds)}s · {v.language}
                  {typeof v.viewCount === 'number' ? ` · ${v.viewCount.toLocaleString()} views` : ''}
                  {typeof v.likeCount === 'number' ? ` · ${v.likeCount.toLocaleString()} likes` : ''}
                </div>
              </div>
              <div className="flex items-center gap-2.5 shrink-0">
                <StatusIndicator status={v.uploadStatus} />
                {onAnalyzeVideo && (
                  <button
                    type="button"
                    onClick={() => onAnalyzeVideo(v.id)}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-blue-500/40 bg-blue-600/15 hover:bg-blue-600/30 text-blue-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                  >
                    <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Analyze</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
