import type {
  AnalysisSection,
  EpistemicCategory,
  ImprovementSuggestion,
  StructuredVideoAnalysisPayload,
  TimestampedEvidence,
} from '../types/domain.ts';

export const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'application/mp4',
  'video/webm',
]);

export const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);

// Free-tier / safe upload limit: 500MB upload cap, 18MB inline fallback threshold
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const MAX_INLINE_GEMINI_BYTES = 18 * 1024 * 1024;

export interface FileValidationResult {
  valid: boolean;
  error?: string;
  normalizedExtension?: '.mp4' | '.mov' | '.webm';
}

export function validateVideoFileInput(params: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}): FileValidationResult {
  const name = params.fileName.trim();
  if (!name) {
    return { valid: false, error: 'File name is required.' };
  }

  const lower = name.toLowerCase();
  const ext = lower.endsWith('.mp4')
    ? '.mp4'
    : lower.endsWith('.mov')
      ? '.mov'
      : lower.endsWith('.webm')
        ? '.webm'
        : '';
  if (!ext || !ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: 'Unsupported file extension. Only .mp4, .mov, and .webm video files are allowed.',
    };
  }

  const mime = params.mimeType.trim().toLowerCase().split(';')[0];
  if (mime && !ALLOWED_VIDEO_MIME_TYPES.has(mime)) {
    return {
      valid: false,
      error: `Unsupported MIME type "${params.mimeType}". Expected video/mp4, video/quicktime, or video/webm.`,
    };
  }

  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    return { valid: false, error: 'Video file is empty (0 bytes).' };
  }

  if (params.sizeBytes > MAX_UPLOAD_BYTES) {
    return {
      valid: false,
      error: `File exceeds the 500 MB upload limit (${(params.sizeBytes / (1024 * 1024)).toFixed(1)} MB).`,
    };
  }

  return { valid: true, normalizedExtension: ext };
}

export function isValidMp4OrMovHeader(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  // ISO Base Media File Format: bytes 4..8 are 'ftyp' (MP4/MOV) or 'moov'/'mdat'/'wide'/'free' for older QuickTime
  const boxType = buffer.subarray(4, 8).toString('ascii');
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(boxType);
}

export function isValidWebmHeader(buffer: Buffer): boolean {
  // WebM / Matroska EBML header starts with 0x1A 0x45 0xDF 0xA3
  if (buffer.length < 4) return false;
  return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
}

export function isValidVideoContainerHeader(
  buffer: Buffer,
  extension?: '.mp4' | '.mov' | '.webm' | string
): boolean {
  if (extension === '.webm') {
    return isValidWebmHeader(buffer);
  }
  if (extension === '.mp4' || extension === '.mov') {
    return isValidMp4OrMovHeader(buffer);
  }
  return isValidMp4OrMovHeader(buffer) || isValidWebmHeader(buffer);
}

const VALID_EPISTEMIC: ReadonlySet<EpistemicCategory> = new Set([
  'DIRECTLY_MEASURED',
  'AI_QUALITATIVE_JUDGMENT',
  'ESTIMATE',
  'UNAVAILABLE',
]);

function isValidSection(val: unknown): val is AnalysisSection {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  const validScore =
    obj.score === null ||
    (typeof obj.score === 'number' && Number.isFinite(obj.score) && obj.score >= 0 && obj.score <= 100);
  const validOptionalStringArray = (field: unknown) =>
    field === undefined || (Array.isArray(field) && field.every((item) => typeof item === 'string'));

  return (
    validScore &&
    typeof obj.summary === 'string' &&
    obj.summary.trim().length > 0 &&
    Array.isArray(obj.findings) &&
    obj.findings.every((item) => typeof item === 'string') &&
    validOptionalStringArray(obj.timestamped_observations) &&
    validOptionalStringArray(obj.actionable_feedback) &&
    validOptionalStringArray(obj.toReach100) &&
    typeof obj.epistemicType === 'string' &&
    VALID_EPISTEMIC.has(obj.epistemicType as EpistemicCategory)
  );
}

function isValidTimestampedEvidence(val: unknown): val is TimestampedEvidence {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return (
    typeof obj.timestamp === 'string' &&
    obj.timestamp.trim().length > 0 &&
    typeof obj.observation === 'string' &&
    obj.observation.trim().length > 0 &&
    typeof obj.category === 'string' &&
    VALID_EPISTEMIC.has(obj.category as EpistemicCategory)
  );
}

function isValidSuggestion(val: unknown): val is ImprovementSuggestion {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.title === 'string' &&
    obj.title.trim().length > 0 &&
    typeof obj.category === 'string' &&
    typeof obj.severity === 'string' &&
    ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(obj.severity) &&
    typeof obj.timestamp === 'string' &&
    typeof obj.evidence === 'string' &&
    typeof obj.actionableFix === 'string' &&
    typeof obj.epistemicType === 'string' &&
    VALID_EPISTEMIC.has(obj.epistemicType as EpistemicCategory)
  );
}

export interface AIValidationResult {
  valid: boolean;
  errors: string[];
  data?: StructuredVideoAnalysisPayload;
}

export function validateVideoAnalysisResponse(raw: unknown): AIValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['AI response must be a JSON object.'] };
  }

  const obj = raw as Record<string, unknown>;

  if (!obj.video_metadata || typeof obj.video_metadata !== 'object') {
    errors.push('Missing or invalid video_metadata object.');
  }

  const sectionKeys = [
    'scene_analysis',
    'dialogue_analysis',
    'audio_analysis',
    'visual_quality',
    'editing_quality',
    'storytelling_quality',
    'hook_strength',
    'pacing_analysis',
    'subtitle_analysis',
  ] as const;

  for (const key of sectionKeys) {
    if (!isValidSection(obj[key])) {
      errors.push(`Invalid or incomplete analysis section: ${key}`);
    }
  }

  if (
    !Array.isArray(obj.improvement_suggestions) ||
    !obj.improvement_suggestions.every(isValidSuggestion)
  ) {
    errors.push('Invalid improvement_suggestions array.');
  }

  if (
    typeof obj.severity !== 'string' ||
    !['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(obj.severity)
  ) {
    errors.push('Invalid top-level severity value.');
  }

  if (!Array.isArray(obj.timestamps) || !obj.timestamps.every(isValidTimestampedEvidence)) {
    errors.push('Invalid timestamps array.');
  }

  if (!Array.isArray(obj.evidence) || !obj.evidence.every(isValidTimestampedEvidence)) {
    errors.push('Invalid evidence array.');
  }

  if (
    typeof obj.confidence !== 'string' ||
    !['LOW', 'MEDIUM', 'HIGH', 'UNAVAILABLE'].includes(obj.confidence)
  ) {
    errors.push('Invalid confidence level.');
  }

  if (!Array.isArray(obj.limitations) || !obj.limitations.every((l) => typeof l === 'string')) {
    errors.push('Invalid limitations array.');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, errors: [], data: raw as StructuredVideoAnalysisPayload };
}

export function computeEvidenceBasedOverallScore(
  payload: StructuredVideoAnalysisPayload
): number | undefined {
  const sections = [
    payload.scene_analysis,
    payload.dialogue_analysis,
    payload.audio_analysis,
    payload.visual_quality,
    payload.editing_quality,
    payload.storytelling_quality,
    payload.hook_strength,
    payload.pacing_analysis,
    payload.subtitle_analysis,
  ];
  const validScores = sections
    .map((s) => s.score)
    .filter((score): score is number => typeof score === 'number' && Number.isFinite(score));

  if (validScores.length === 0) {
    return undefined;
  }

  const avg = validScores.reduce((sum, s) => sum + s, 0) / validScores.length;
  return Math.round(avg * 10) / 10;
}

export function isValidFirestoreId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(id);
}

export function sanitizeId(prefix: string): string {
  const raw = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${raw}`.slice(0, 64);
}

const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

/**
 * Extracts and strictly validates an 11-character YouTube video ID from either
 * a raw ID or a standard YouTube URL (watch, shorts, embed, live, youtu.be).
 * Rejects arbitrary hosts or non-HTTP(S) schemes to prevent SSRF.
 */
export function extractYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (YOUTUBE_VIDEO_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return null;
  }

  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0] || '';
    return YOUTUBE_VIDEO_ID_REGEX.test(seg) ? seg : null;
  }

  const vParam = parsed.searchParams.get('v') || '';
  if (YOUTUBE_VIDEO_ID_REGEX.test(vParam)) {
    return vParam;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (
    segments.length >= 2 &&
    ['shorts', 'embed', 'live', 'v'].includes(segments[0]) &&
    YOUTUBE_VIDEO_ID_REGEX.test(segments[1])
  ) {
    return segments[1];
  }

  return null;
}

export function buildCanonicalYouTubeWatchUrl(videoId: string): string {
  if (!YOUTUBE_VIDEO_ID_REGEX.test(videoId)) {
    throw new Error('Invalid YouTube video ID.');
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

