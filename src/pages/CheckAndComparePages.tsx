import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, GitCompare } from 'lucide-react';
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
import { buildVideoComparison } from '../lib/comparisonEngine.ts';
import { getActiveOwnerId, saveRecord } from '../services/db/repository.ts';
import type {
  ActualPerformance,
  AppPageId,
  ImprovementHistory,
  Video,
  VideoAnalysis,
  VideoComparison,
} from '../types/domain.ts';

interface CheckAndCompareProps {
  videos: Video[];
  analyses: VideoAnalysis[];
  comparisons: VideoComparison[];
  improvements: ImprovementHistory[];
  performances: ActualPerformance[];
  onRefreshDb: () => Promise<void>;
  onNavigate: (page: AppPageId) => void;
}

export function CheckNextVideoPage({
  videos,
  analyses,
  improvements,
  onRefreshDb,
  onNavigate,
}: CheckAndCompareProps) {
  const draftVideos = videos.filter((v) => v.source === 'upload');
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  const handleCycleStatus = async (item: ImprovementHistory) => {
    const order: ImprovementHistory['status'][] = ['OPEN', 'IN_PROGRESS', 'APPLIED', 'VERIFIED'];
    const nextStatus = order[(order.indexOf(item.status) + 1) % order.length];
    setUpdatingId(item.id);
    try {
      await saveRecord('improvement_history', {
        ...item,
        status: nextStatus,
        updatedAt: new Date().toISOString(),
      });
      await onRefreshDb();
    } finally {
      setUpdatingId(null);
    }
  };

  if (draftVideos.length === 0) {
    return (
      <EmptyStateCard
        title="No pre-publish drafts staged"
        description="Upload your upcoming Short or long-form video in Video Analyzer to inspect hook strength, audio, and pre-publish readiness before uploading to YouTube."
        actionLabel="Analyze Upcoming Video"
        onAction={() => onNavigate('video-analyzer')}
      />
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Pre-Publish Draft Readiness
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Draft videos and their latest AI analysis status before YouTube publication
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('video-analyzer')}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium"
          >
            Upload New Cut
          </button>
        </div>

        <div className="divide-y divide-slate-800/80">
          {draftVideos.map((v) => {
            const latestAnalysis = analyses.find((a) => a.videoId === v.id);
            return (
              <div
                key={v.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-100 truncate">{v.title}</div>
                  <div className="text-xs text-slate-400 font-mono-tabular">
                    {v.format} · {Math.round(v.durationSeconds)}s ·{' '}
                    {latestAnalysis
                      ? `v${latestAnalysis.version} (${typeof latestAnalysis.overallScore === 'number' ? `${latestAnalysis.overallScore}/100` : 'Score N/A'})`
                      : 'Not yet analyzed'}
                  </div>
                </div>
                <StatusIndicator status={latestAnalysis?.status || v.uploadStatus} />
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <h2 className="font-display text-base font-semibold text-slate-100">
          Pre-Publish Fix Checklist
        </h2>
        {improvements.length === 0 ? (
          <p className="text-sm text-slate-400">
            Actionable fixes will populate automatically after your first completed video analysis.
          </p>
        ) : (
          <div className="divide-y divide-slate-800/80">
            {improvements.slice(0, 10).map((item) => (
              <div
                key={item.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium text-slate-100">{item.actionTitle}</div>
                  <div className="text-xs text-slate-400 mt-0.5">
                    {item.category} · v{item.version} {item.notes ? `· ${item.notes}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={updatingId === item.id}
                  onClick={() => handleCycleStatus(item)}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-700 bg-[#070B14] hover:border-blue-500/60 text-xs font-mono-tabular text-slate-200 whitespace-nowrap self-start sm:self-center"
                >
                  {item.status}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function ComparisonPage({
  videos,
  analyses,
  comparisons,
  performances,
  onRefreshDb,
  onNavigate,
}: CheckAndCompareProps) {
  const [targetId, setTargetId] = useState(videos[0]?.id || '');
  const [baselineId, setBaselineId] = useState(videos[1]?.id || videos[0]?.id || '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (videos.length === 0) return;
    if (!targetId || !videos.some((v) => v.id === targetId)) {
      setTargetId(videos[0].id);
    }
    if (!baselineId || !videos.some((v) => v.id === baselineId)) {
      setBaselineId((videos[1] || videos[0]).id);
    }
  }, [videos, targetId, baselineId]);

  if (videos.length < 2) {
    return (
      <EmptyStateCard
        title="Need at least two videos to compare"
        description="Sync published YouTube videos or upload two draft versions in Video Analyzer to compare repeated mistakes and improvements."
        actionLabel="Go to Video Analyzer"
        onAction={() => onNavigate('video-analyzer')}
      />
    );
  }

  const pickBestAnalysis = (vidId: string) => {
    const matching = analyses
      .filter((a) => a.videoId === vidId && a.status === 'ANALYZED')
      .sort((a, b) => (b.version || 0) - (a.version || 0));
    return matching.find((a) => a.processingMode !== 'METADATA_ONLY') || matching[0];
  };

  const targetVideo = videos.find((v) => v.id === targetId) || videos[0];
  const baselineVideo = videos.find((v) => v.id === baselineId) || videos[1];
  const targetAnalysis = pickBestAnalysis(targetVideo.id);
  const baselineAnalysis = pickBestAnalysis(baselineVideo.id);
  const baselinePerf = performances.find((p) => p.videoId === baselineVideo.id);

  const handleCompare = async () => {
    setSaving(true);
    try {
      const comparison = buildVideoComparison({
        ownerId: getActiveOwnerId(),
        targetVideo,
        targetAnalysis,
        baselineVideo,
        baselineAnalysis,
        baselinePerformance: baselinePerf,
      });
      await saveRecord('video_comparisons', comparison);
      await onRefreshDb();
    } finally {
      setSaving(false);
    }
  };

  const chartData =
    targetAnalysis && baselineAnalysis
      ? [
          {
            metric: 'Hook',
            target: targetAnalysis.hookStrength?.score ?? 0,
            baseline: baselineAnalysis.hookStrength?.score ?? 0,
          },
          {
            metric: 'Pacing',
            target: targetAnalysis.pacingAnalysis?.score ?? 0,
            baseline: baselineAnalysis.pacingAnalysis?.score ?? 0,
          },
          {
            metric: 'Story',
            target: targetAnalysis.storytellingQuality?.score ?? 0,
            baseline: baselineAnalysis.storytellingQuality?.score ?? 0,
          },
          {
            metric: 'Editing',
            target: targetAnalysis.editingQuality?.score ?? 0,
            baseline: baselineAnalysis.editingQuality?.score ?? 0,
          },
          {
            metric: 'Audio',
            target: targetAnalysis.audioAnalysis?.score ?? 0,
            baseline: baselineAnalysis.audioAnalysis?.score ?? 0,
          },
        ]
      : [];

  const latestCmp =
    comparisons.find(
      (c) => c.targetVideoId === targetVideo.id && c.baselineVideoId === baselineVideo.id
    ) || comparisons[0];

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Target Video (New / Current)
            </label>
            <select
              value={targetVideo.id}
              onChange={(e) => setTargetId(e.target.value)}
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              {videos.map((v) => (
                <option key={v.id} value={v.id}>
                  [{v.source === 'youtube' ? 'Published' : 'Draft'}] {v.title}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Baseline Video (Historical / Best)
            </label>
            <select
              value={baselineVideo.id}
              onChange={(e) => setBaselineId(e.target.value)}
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              {videos.map((v) => (
                <option key={v.id} value={v.id}>
                  [{v.source === 'youtube' ? 'Published' : 'Draft'}] {v.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        <button
          type="button"
          onClick={handleCompare}
          disabled={saving}
          className="min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium inline-flex items-center gap-2"
        >
          <GitCompare className="w-4 h-4" aria-hidden="true" />
          <span>{saving ? 'Comparing...' : 'Run Historical Comparison'}</span>
        </button>
      </section>

      {chartData.length > 0 && (
        <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6">
          <h3 className="font-display text-base font-semibold text-slate-100 mb-3">
            AI Structural Dimension Delta (Target vs Baseline)
          </h3>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis dataKey="metric" stroke="#94A3B8" fontSize={11} />
                <YAxis domain={[0, 100]} stroke="#94A3B8" fontSize={11} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0A1020',
                    borderColor: '#1E293B',
                    borderRadius: '8px',
                    fontSize: '12px',
                  }}
                />
                <Bar dataKey="target" name="Target" fill="#3B82F6" radius={[4, 4, 0, 0]} />
                <Bar dataKey="baseline" name="Baseline" fill="#8B5CF6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      )}

      {latestCmp && (
        <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-base font-semibold text-slate-100">
              Latest Comparison Result
            </h3>
            <span className="text-xs font-mono-tabular text-slate-400">
              {latestCmp.comparisonType} · {new Date(latestCmp.createdAt).toLocaleString()}
            </span>
          </div>
          <p className="text-sm text-slate-200">{latestCmp.summary}</p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-lg border border-slate-800 bg-[#070B14] p-4 space-y-2">
              <div className="text-xs font-semibold text-emerald-400 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                <span>Improvements Made</span>
              </div>
              {latestCmp.improvementsMade.length === 0 ? (
                <p className="text-xs text-slate-400">None detected yet.</p>
              ) : (
                <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
                  {latestCmp.improvementsMade.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#070B14] p-4 space-y-2">
              <div className="text-xs font-semibold text-amber-400 flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4" />
                <span>Repeated Mistakes</span>
              </div>
              {latestCmp.repeatedMistakes.length === 0 ? (
                <p className="text-xs text-slate-400">No repeated high-severity mistakes.</p>
              ) : (
                <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
                  {latestCmp.repeatedMistakes.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#070B14] p-4 space-y-2">
              <div className="text-xs font-semibold text-rose-400">Unresolved Problems</div>
              {latestCmp.unresolvedProblems.length === 0 ? (
                <p className="text-xs text-slate-400">None flagged.</p>
              ) : (
                <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
                  {latestCmp.unresolvedProblems.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {latestCmp.limitations.length > 0 && (
            <div className="pt-2 border-t border-slate-800 text-xs text-amber-300/90 space-y-1">
              {latestCmp.limitations.map((lim, i) => (
                <div key={i}>Limitation: {lim}</div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
