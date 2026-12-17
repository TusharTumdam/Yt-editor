import { AlertTriangle, Ban, CheckCircle2, Clock, HelpCircle, XCircle } from 'lucide-react';
import type { AnalysisStatus, EpistemicCategory, TestStatus } from '../types/domain.ts';

export function StatusIndicator({
  status,
  label,
}: {
  status: AnalysisStatus | TestStatus | 'READY' | 'CONNECTED' | 'DISCONNECTED' | 'COMPLETED' | 'FALLBACK_INDEXEDDB';
  label?: string;
}) {
  const text = label || status.replace(/_/g, ' ');

  if (
    status === 'ANALYZED' ||
    status === 'PASS' ||
    status === 'READY' ||
    status === 'CONNECTED' ||
    status === 'COMPLETED'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
    );
  }

  if (status === 'BLOCKED' || status === 'FALLBACK_INDEXEDDB' || status === 'DISCONNECTED') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
        <Ban className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
    );
  }

  if (status === 'FAILED' || status === 'FAIL') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-400 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
    );
  }

  if (status === 'PROCESSING' || status === 'UPLOADED') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-400 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
      <HelpCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

export function EpistemicLabel({ type }: { type: EpistemicCategory }) {
  const labels: Record<EpistemicCategory, { text: string; tone: string }> = {
    DIRECTLY_MEASURED: { text: 'Measured fact', tone: 'text-emerald-400' },
    AI_QUALITATIVE_JUDGMENT: { text: 'AI judgment', tone: 'text-blue-400' },
    ESTIMATE: { text: 'Estimate', tone: 'text-purple-400' },
    UNAVAILABLE: { text: 'Data unavailable', tone: 'text-amber-400' },
  };
  const cfg = labels[type];
  return <span className={`text-xs font-medium ${cfg.tone}`}>{cfg.text}</span>;
}

export function BlockedStateCard({
  title,
  reason,
  missingItems,
  actionLabel,
  onAction,
}: {
  title: string;
  reason: string;
  missingItems?: string[];
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="rounded-xl border border-amber-500/30 bg-[#0E1526] p-6">
      <div className="flex items-start gap-3.5">
        <div className="p-2 rounded-lg bg-amber-500/10 text-amber-400 shrink-0">
          <AlertTriangle className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-slate-100">{title}</h3>
            <StatusIndicator status="BLOCKED" label="BLOCKED" />
          </div>
          <p className="text-sm text-slate-300 leading-relaxed">{reason}</p>
          {missingItems && missingItems.length > 0 && (
            <div className="pt-1 text-xs text-slate-400 font-mono-tabular">
              Required: {missingItems.join(' · ')}
            </div>
          )}
          {actionLabel && onAction && (
            <div className="pt-2">
              <button
                type="button"
                onClick={onAction}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium transition-colors whitespace-nowrap"
              >
                {actionLabel}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function EmptyStateCard({
  title,
  description,
  actionLabel,
  onAction,
}: {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-[#0E1526] p-8 text-center">
      <h3 className="text-base font-semibold text-slate-100">{title}</h3>
      <p className="mt-2 text-sm text-slate-400 max-w-md mx-auto leading-relaxed">{description}</p>
      {actionLabel && onAction && (
        <div className="mt-5">
          <button
            type="button"
            onClick={onAction}
            className="min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium transition-colors whitespace-nowrap"
          >
            {actionLabel}
          </button>
        </div>
      )}
    </div>
  );
}
