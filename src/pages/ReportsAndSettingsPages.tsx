import { useEffect, useState } from 'react';
import { Database, Download, FileJson, RefreshCw } from 'lucide-react';
import { EmptyStateCard, StatusIndicator } from '../components/StatusPrimitives.tsx';
import type { YouTubeConnectionState } from '../hooks/useCreatorStore.ts';
import { buildReportPdfDocument, serializeReportToJson } from '../lib/reportExport.ts';
import { runPersistenceRoundTripTest } from '../services/db/repository.ts';
import type {
  AppPageId,
  Report,
  SupportedLanguage,
  SystemHealthStatus,
  TargetRegion,
  UserSettings,
} from '../types/domain.ts';

export function ReportsPage({
  reports,
  onNavigate,
}: {
  reports: Report[];
  onNavigate: (page: AppPageId) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>(reports[0]?.id || '');

  useEffect(() => {
    if (reports.length === 0) return;
    if (!selectedId || !reports.some((r) => r.id === selectedId)) {
      setSelectedId(reports[0].id);
    }
  }, [reports, selectedId]);

  if (reports.length === 0) {
    return (
      <EmptyStateCard
        title="No video reports generated yet"
        description="Complete a video analysis in Video Analyzer to generate an exportable PDF and JSON improvement report."
        actionLabel="Analyze a Video"
        onAction={() => onNavigate('video-analyzer')}
      />
    );
  }

  const activeReport = reports.find((r) => r.id === selectedId) || reports[0];

  const handleExportJson = () => {
    const json = serializeReportToJson(activeReport);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeReport.id}_report.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportPdf = () => {
    const doc = buildReportPdfDocument(activeReport);
    doc.save(`${activeReport.id}_report.pdf`);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      {/* Report List */}
      <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-4 space-y-2 h-fit">
        <div className="text-xs font-medium text-slate-400 px-2 pb-1">Saved Reports</div>
        {reports.map((rep) => {
          const active = rep.id === activeReport.id;
          return (
            <button
              key={rep.id}
              type="button"
              onClick={() => setSelectedId(rep.id)}
              className={`w-full min-h-[48px] p-3 rounded-lg text-left transition-colors ${
                active
                  ? 'bg-blue-600/15 border border-blue-500/30 text-slate-100'
                  : 'hover:bg-slate-800/50 border border-transparent text-slate-300'
              }`}
            >
              <div className="text-sm font-medium truncate">{rep.videoTitle}</div>
              <div className="text-xs text-slate-400 font-mono-tabular mt-0.5">
                {typeof rep.overallScore === 'number' ? `${rep.overallScore}/100` : 'Score N/A'} ·{' '}
                {new Date(rep.createdAt).toLocaleDateString()}
              </div>
            </button>
          );
        })}
      </div>

      {/* Report Detail Viewer */}
      <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-4">
          <div>
            <h2 className="font-display text-lg font-bold text-slate-100">
              {activeReport.videoTitle}
            </h2>
            <div className="text-xs text-slate-400 font-mono-tabular mt-1">
              Score:{' '}
              {typeof activeReport.overallScore === 'number'
                ? `${activeReport.overallScore}/100`
                : 'Unavailable (missing evidence)'}{' '}
              · Generated {new Date(activeReport.createdAt).toLocaleString()}
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleExportJson}
              className="min-h-[44px] px-3.5 py-2 rounded-lg border border-slate-700 bg-[#131C31] hover:border-blue-500/60 text-xs font-medium text-slate-100 inline-flex items-center gap-1.5"
            >
              <FileJson className="w-4 h-4 text-blue-400" aria-hidden="true" />
              <span>Export JSON</span>
            </button>
            <button
              type="button"
              onClick={handleExportPdf}
              className="min-h-[44px] px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white inline-flex items-center gap-1.5"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              <span>Export PDF</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-emerald-400">Strengths</h3>
            <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
              {activeReport.strengths.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          </div>
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-rose-400">Weaknesses</h3>
            {activeReport.weaknesses.length === 0 ? (
              <p className="text-xs text-slate-400">None flagged below threshold.</p>
            ) : (
              <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
                {activeReport.weaknesses.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <h3 className="text-xs font-semibold text-slate-200">Timestamped Issues</h3>
          {activeReport.timestampedIssues.length === 0 ? (
            <p className="text-xs text-slate-400">No timestamped observations recorded.</p>
          ) : (
            <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
              {activeReport.timestampedIssues.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-1.5">
          <h3 className="text-xs font-semibold text-blue-400">Priority Improvements</h3>
          <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
            {activeReport.priorityImprovements.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>

        {activeReport.comparisonSummary && (
          <div className="space-y-1">
            <h3 className="text-xs font-semibold text-purple-400">Comparison Results</h3>
            <p className="text-xs text-slate-300">{activeReport.comparisonSummary}</p>
          </div>
        )}

        <div className="space-y-1.5 border-t border-slate-800/80 pt-4">
          <h3 className="text-xs font-semibold text-amber-400">Data Limitations</h3>
          {activeReport.dataLimitations.length === 0 ? (
            <p className="text-xs text-slate-400">None reported.</p>
          ) : (
            <ul className="text-xs text-amber-200/90 space-y-1 list-disc pl-4">
              {activeReport.dataLimitations.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-1.5">
          <h3 className="text-xs font-semibold text-slate-200">Recommended Next Steps</h3>
          <ul className="text-xs text-slate-300 space-y-1 list-disc pl-4">
            {activeReport.recommendedNextSteps.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

export function SettingsPage({
  settings,
  health,
  ytStatus,
  storageMode,
  onUpdateSettings,
  onRefreshStatus,
}: {
  settings: UserSettings;
  health: SystemHealthStatus | null;
  ytStatus: YouTubeConnectionState;
  storageMode: 'firestore' | 'indexeddb';
  onUpdateSettings: (
    partial: Partial<
      Pick<
        UserSettings,
        'preferredLanguage' | 'targetAudience' | 'defaultFormat' | 'allowExternalVideoProcessing'
      >
    >
  ) => Promise<UserSettings>;
  onRefreshStatus: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [dbTestResult, setDbTestResult] = useState<{
    status: 'PASS' | 'FAIL';
    backend: string;
    details: string;
  } | null>(null);

  const handleSave = async (
    partial: Partial<
      Pick<
        UserSettings,
        'preferredLanguage' | 'targetAudience' | 'defaultFormat' | 'allowExternalVideoProcessing'
      >
    >
  ) => {
    setSaving(true);
    setSaveMsg(null);
    try {
      await onUpdateSettings(partial);
      setSaveMsg('Preferences saved.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunDbTest = async () => {
    const res = await runPersistenceRoundTripTest();
    setDbTestResult(res);
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Creator Preferences */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <h2 className="font-display text-base font-semibold text-slate-100">
          Creator & Regional Preferences
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Default Language
            </label>
            <select
              value={settings.preferredLanguage}
              disabled={saving}
              onChange={(e) =>
                handleSave({ preferredLanguage: e.target.value as SupportedLanguage })
              }
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              <option value="en">English</option>
              <option value="hi">Hindi</option>
              <option value="hinglish">Hinglish</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Target Audience
            </label>
            <select
              value={settings.targetAudience}
              disabled={saving}
              onChange={(e) => handleSave({ targetAudience: e.target.value as TargetRegion })}
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              <option value="IN">India</option>
              <option value="US">USA</option>
              <option value="BOTH">India + USA</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Default Video Format
            </label>
            <select
              value={settings.defaultFormat}
              disabled={saving}
              onChange={(e) =>
                handleSave({ defaultFormat: e.target.value as UserSettings['defaultFormat'] })
              }
              className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100"
            >
              <option value="auto">Auto-detect (&le;60s Shorts)</option>
              <option value="shorts">YouTube Shorts</option>
              <option value="long">Long-form</option>
            </select>
          </div>
        </div>

        <label className="flex items-start gap-2.5 pt-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.allowExternalVideoProcessing}
            disabled={saving}
            onChange={(e) =>
              handleSave({ allowExternalVideoProcessing: e.target.checked })
            }
            className="mt-0.5 w-4 h-4 accent-blue-600"
          />
          <span className="text-xs text-slate-300 leading-relaxed">
            Pre-approve sending uploaded draft videos/frames to server-side Google Gemini API during Video Analyzer jobs.
          </span>
        </label>

        {saveMsg && <div className="text-xs text-emerald-400">{saveMsg}</div>}
      </section>

      {/* Diagnostics & Persistence Test */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              System Diagnostics & Secret Status
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Secrets are read strictly from server-side environment variables (never exposed to browser).
            </p>
          </div>
          <button
            type="button"
            onClick={onRefreshStatus}
            className="min-h-[44px] px-3.5 py-2 rounded-lg border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>Re-check Health</span>
          </button>
        </div>

        <div className="divide-y divide-slate-800/80 text-sm">
          <div className="py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-slate-200 font-medium">Backend Health (`/api/health`)</div>
              <div className="text-xs text-slate-400 font-mono-tabular">
                Node {health?.server.nodeVersion || '—'} · Uptime {health?.server.uptimeSeconds ?? 0}s
              </div>
            </div>
            <StatusIndicator status={health ? 'PASS' : 'FAIL'} label={health ? 'OK' : 'UNREACHABLE'} />
          </div>

          <div className="py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-slate-200 font-medium">Gemini API Key (`GEMINI_API_KEY`)</div>
              <div className="text-xs text-slate-400 font-mono-tabular">
                {health?.integrations.gemini.configured
                  ? `Model: ${health.integrations.gemini.model}`
                  : `Missing: ${health?.integrations.gemini.missingVars.join(', ')}`}
              </div>
            </div>
            <StatusIndicator status={health?.integrations.gemini.status || 'BLOCKED'} />
          </div>

          <div className="py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-slate-200 font-medium">
                YouTube OAuth (`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`)
              </div>
              <div className="text-xs text-slate-400 font-mono-tabular">
                {ytStatus.configured
                  ? `Callback: ${health?.integrations.youtubeOAuth.redirectUri || ''}`
                  : `Missing: ${ytStatus.missingVars.join(', ')}`}
              </div>
            </div>
            <StatusIndicator
              status={ytStatus.connected ? 'CONNECTED' : ytStatus.configured ? 'READY' : 'BLOCKED'}
            />
          </div>

          <div className="py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-slate-200 font-medium">Database Layer</div>
              <div className="text-xs text-slate-400 font-mono-tabular">
                Active: {storageMode === 'firestore' ? 'Firebase Firestore' : 'IndexedDB Fallback'}
              </div>
            </div>
            <button
              type="button"
              onClick={handleRunDbTest}
              className="min-h-[44px] px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white inline-flex items-center gap-1.5"
            >
              <Database className="w-4 h-4" aria-hidden="true" />
              <span>Run Persistence Test</span>
            </button>
          </div>
        </div>

        {dbTestResult && (
          <div className="rounded-lg border border-slate-800 bg-[#070B14] p-3.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-300">{dbTestResult.details}</span>
            <StatusIndicator status={dbTestResult.status} />
          </div>
        )}
      </section>
    </div>
  );
}
