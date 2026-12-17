import type {
  ActualPerformance,
  Video,
  VideoAnalysis,
  VideoComparison,
} from '../types/domain.ts';
import { sanitizeId } from './validators.ts';

export interface ComparisonInput {
  ownerId: string;
  targetVideo: Video;
  targetAnalysis?: VideoAnalysis;
  baselineVideo: Video;
  baselineAnalysis?: VideoAnalysis;
  baselinePerformance?: ActualPerformance;
}

export function buildVideoComparison(input: ComparisonInput): VideoComparison {
  const {
    ownerId,
    targetVideo,
    targetAnalysis,
    baselineVideo,
    baselineAnalysis,
    baselinePerformance,
  } = input;

  const isTargetUnpublished = targetVideo.source === 'upload';
  const isBaselinePublished = baselineVideo.source === 'youtube';

  const comparisonType: VideoComparison['comparisonType'] =
    targetVideo.id === baselineVideo.id
      ? 'version_diff'
      : isTargetUnpublished && isBaselinePublished
        ? 'unpublished_vs_published'
        : 'published_vs_best';

  const repeatedMistakes: string[] = [];
  const improvementsMade: string[] = [];
  const unresolvedProblems: string[] = [];
  const limitations: string[] = [];

  if (isTargetUnpublished && isBaselinePublished) {
    limitations.push(
      'Target video is an unpublished draft: AI quality scores cannot be directly equated to published YouTube views, CTR, or retention metrics.'
    );
  }

  if (!targetAnalysis) {
    limitations.push('Target video has no completed AI analysis yet.');
  }
  if (!baselineAnalysis) {
    limitations.push('Baseline video has no completed AI analysis; structural comparison is limited to measured metadata.');
  }

  // Compare durations and format consistency
  if (targetVideo.format !== baselineVideo.format) {
    unresolvedProblems.push(
      `Format shift detected: target is ${targetVideo.format} (${targetVideo.durationSeconds}s) while baseline is ${baselineVideo.format} (${baselineVideo.durationSeconds}s).`
    );
  }

  // Compare AI qualitative categories when both analyses exist
  if (targetAnalysis && baselineAnalysis) {
    const targetWeakCats = new Set(
      (targetAnalysis.improvementSuggestions ?? [])
        .filter((s) => s.severity === 'CRITICAL' || s.severity === 'HIGH')
        .map((s) => s.category)
    );
    const baselineWeakCats = new Set(
      (baselineAnalysis.improvementSuggestions ?? [])
        .filter((s) => s.severity === 'CRITICAL' || s.severity === 'HIGH')
        .map((s) => s.category)
    );

    for (const cat of targetWeakCats) {
      if (baselineWeakCats.has(cat)) {
        repeatedMistakes.push(`Recurring ${cat.toLowerCase()} weakness present in both videos.`);
      } else {
        unresolvedProblems.push(`New high-severity ${cat.toLowerCase()} issue flagged in target video.`);
      }
    }

    for (const cat of baselineWeakCats) {
      if (!targetWeakCats.has(cat)) {
        improvementsMade.push(`Resolved previous high-severity ${cat.toLowerCase()} weakness from baseline.`);
      }
    }

    if (
      typeof targetAnalysis.overallScore === 'number' &&
      typeof baselineAnalysis.overallScore === 'number'
    ) {
      const delta = Math.round((targetAnalysis.overallScore - baselineAnalysis.overallScore) * 10) / 10;
      if (delta > 0) {
        improvementsMade.push(`AI structural quality score improved by +${delta} points vs baseline.`);
      } else if (delta < 0) {
        unresolvedProblems.push(`AI structural quality score is ${delta} points lower than baseline.`);
      }
    }
  }

  if (baselinePerformance && baselinePerformance.dataAvailability !== 'UNAVAILABLE') {
    improvementsMade.push(
      `Baseline measured YouTube performance: ${baselinePerformance.views.toLocaleString()} views` +
        (typeof baselinePerformance.retentionPercent === 'number'
          ? `, ${baselinePerformance.retentionPercent}% avg retention`
          : '') +
        '.'
    );
  } else if (isBaselinePublished) {
    limitations.push('YouTube Analytics retention/CTR metrics are unavailable or pending sync for the baseline video.');
  }

  const now = new Date().toISOString();
  const summaryParts: string[] = [
    `Compared "${targetVideo.title}" (${targetVideo.source}) against "${baselineVideo.title}" (${baselineVideo.source}).`,
  ];
  if (improvementsMade.length > 0) summaryParts.push(`${improvementsMade.length} improvement(s) identified.`);
  if (repeatedMistakes.length > 0) summaryParts.push(`${repeatedMistakes.length} repeated mistake(s) detected.`);
  if (unresolvedProblems.length > 0) summaryParts.push(`${unresolvedProblems.length} unresolved item(s) flagged.`);

  return {
    id: sanitizeId('cmp'),
    ownerId,
    targetVideoId: targetVideo.id,
    baselineVideoId: baselineVideo.id,
    comparisonType,
    repeatedMistakes: repeatedMistakes.slice(0, 15),
    improvementsMade: improvementsMade.slice(0, 15),
    unresolvedProblems: unresolvedProblems.slice(0, 15),
    summary: summaryParts.join(' '),
    limitations: limitations.slice(0, 10),
    createdAt: now,
    updatedAt: now,
  };
}
