import { jsPDF } from 'jspdf';
import type { Report, VideoAnalysis, VideoComparison } from '../types/domain.ts';
import { sanitizeId } from './validators.ts';

export function buildReportFromAnalysis(params: {
  ownerId: string;
  videoTitle: string;
  analysis: VideoAnalysis;
  comparison?: VideoComparison;
}): Report {
  const { ownerId, videoTitle, analysis, comparison } = params;

  const strengths: string[] = [];
  const weaknesses: string[] = [];

  const sectionEntries: Array<
    [
      string,
      (
        | {
            score: number | null;
            summary: string;
            timestamped_observations?: string[];
            actionable_feedback?: string[];
            toReach100?: string[];
          }
        | undefined
      ),
    ]
  > = [
    ['Hook Strength', analysis.hookStrength],
    ['Pacing', analysis.pacingAnalysis],
    ['Storytelling', analysis.storytellingQuality],
    ['Editing', analysis.editingQuality],
    ['Dialogue', analysis.dialogueAnalysis],
    ['Audio', analysis.audioAnalysis],
    ['Visuals', analysis.visualQuality],
    ['Subtitles', analysis.subtitleAnalysis],
    ['Scenes', analysis.sceneAnalysis],
  ];

  const sectionTimestamps: string[] = [];
  const sectionFeedback: string[] = [];

  for (const [label, sec] of sectionEntries) {
    if (!sec) continue;
    if (sec.timestamped_observations?.length) {
      for (const obs of sec.timestamped_observations.slice(0, 2)) {
        sectionTimestamps.push(`[${label}] ${obs}`);
      }
    }
    const tips = sec.toReach100?.length ? sec.toReach100 : sec.actionable_feedback;
    if (tips?.length) {
      for (const fb of tips.slice(0, 1)) {
        sectionFeedback.push(`${label}: ${fb}`);
      }
    }
    if (sec.score === null) continue;
    if (sec.score >= 70) {
      strengths.push(`${label} (${sec.score}/100): ${sec.summary}`);
    } else if (sec.score < 60) {
      weaknesses.push(`${label} (${sec.score}/100): ${sec.summary}`);
    }
  }

  if (strengths.length === 0 && analysis.status === 'ANALYZED') {
    strengths.push('No dimension scored >= 70 with available evidence; review section breakdowns below.');
  }

  const timestampedIssues = [
    ...(analysis.evidence ?? []).map((ev) => `[${ev.timestamp}] (${ev.category}) ${ev.observation}`),
    ...sectionTimestamps,
  ].slice(0, 20);

  const priorityImprovements = (analysis.improvementSuggestions ?? [])
    .slice(0, 15)
    .map((s) => `[${s.severity} @ ${s.timestamp}] ${s.title}: ${s.actionableFix}`);

  const recommendedNextSteps = [
    ...(analysis.improvementSuggestions ?? []).slice(0, 5).map((s) => `${s.category}: ${s.actionableFix}`),
    ...sectionFeedback,
  ].slice(0, 15);

  const limitations = [...(analysis.limitations ?? [])];
  if (typeof analysis.overallScore !== 'number') {
    limitations.push('Overall score omitted because insufficient measured evidence was available.');
  }

  const now = new Date().toISOString();

  const clamp = (val: string, max = 950) => (val.length > max ? `${val.slice(0, max - 3)}...` : val);

  return {
    id: sanitizeId('rep'),
    ownerId,
    videoId: analysis.videoId,
    analysisId: analysis.id,
    videoTitle: clamp(videoTitle, 200),
    ...(typeof analysis.overallScore === 'number' ? { overallScore: analysis.overallScore } : {}),
    strengths: strengths.slice(0, 15).map((s) => clamp(s)),
    weaknesses: weaknesses.slice(0, 15).map((w) => clamp(w)),
    timestampedIssues: timestampedIssues.map((t) => clamp(t)),
    priorityImprovements: priorityImprovements.map((p) => clamp(p)),
    ...(comparison ? { comparisonSummary: clamp(comparison.summary, 1950) } : {}),
    dataLimitations: limitations.slice(0, 10).map((l) => clamp(l)),
    recommendedNextSteps: recommendedNextSteps.map((n) => clamp(n)),
    createdAt: now,
    updatedAt: now,
  };
}

export function serializeReportToJson(report: Report): string {
  return JSON.stringify(
    {
      schemaVersion: '1.0',
      generatedBy: 'NOVA YOUTUBE AI',
      report,
    },
    null,
    2
  );
}

export function buildReportPdfDocument(report: Report): jsPDF {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const margin = 44;
  const maxWidth = 507;
  let y = 52;

  const ensureSpace = (needed: number) => {
    if (y + needed > 790) {
      doc.addPage();
      y = 52;
    }
  };

  const addHeading = (text: string) => {
    ensureSpace(32);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(25, 45, 95);
    doc.text(text, margin, y);
    y += 18;
  };

  const addParagraph = (text: string) => {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(40, 48, 64);
    const lines = doc.splitTextToSize(text, maxWidth) as string[];
    for (const line of lines) {
      ensureSpace(15);
      doc.text(line, margin, y);
      y += 14;
    }
    y += 4;
  };

  const addList = (title: string, items: string[]) => {
    addHeading(title);
    if (items.length === 0) {
      addParagraph('None recorded.');
      return;
    }
    for (const item of items) {
      addParagraph(`• ${item}`);
    }
  };

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(15, 23, 42);
  doc.text('NOVA YOUTUBE AI — Video Improvement Report', margin, y);
  y += 22;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(11);
  doc.setTextColor(71, 85, 105);
  doc.text(`Video: ${report.videoTitle}`, margin, y);
  y += 16;
  doc.text(
    `Overall Score: ${typeof report.overallScore === 'number' ? `${report.overallScore}/100` : 'Unavailable (insufficient evidence)'}`,
    margin,
    y
  );
  y += 16;
  doc.text(`Generated: ${new Date(report.createdAt).toLocaleString()}`, margin, y);
  y += 24;

  addList('Strengths', report.strengths);
  addList('Weaknesses', report.weaknesses);
  addList('Timestamped Issues', report.timestampedIssues);
  addList('Priority Improvements', report.priorityImprovements);

  if (report.comparisonSummary) {
    addHeading('Comparison Results');
    addParagraph(report.comparisonSummary);
  }

  addList('Data Limitations', report.dataLimitations);
  addList('Recommended Next Steps', report.recommendedNextSteps);

  return doc;
}
