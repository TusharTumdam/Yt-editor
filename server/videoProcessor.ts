import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileState, GoogleGenAI } from '@google/genai';
import {
  MAX_INLINE_GEMINI_BYTES,
  MAX_VIDEO_DURATION_SECONDS,
  buildCanonicalYouTubeWatchUrl,
  enforceVideoAnalysisEvidenceIntegrity,
  extractYouTubeVideoId,
  isValidVideoContainerHeader,
  sanitizeUploadFileName,
  validateVideoAnalysisResponse,
} from '../src/lib/validators.ts';
import type {
  StructuredVideoAnalysisPayload,
  SupportedLanguage,
  TargetRegion,
  VideoFormat,
} from '../src/types/domain.ts';
import { GEMINI_FAST_MODEL, GEMINI_MODEL, getServerConfig } from './config.ts';
import {
  JobConflictError,
  PersistenceBlockedError,
  QuotaExceededError,
  type AnalysisJobRecord,
  type PersistenceStore,
  type StagedUploadRecord,
} from './persistence.ts';

export const UPLOAD_TMP_DIR = path.resolve(os.tmpdir(), 'nova-youtube-uploads');
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const JOB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_JOBS_PER_USER = Number(process.env['MAX_CONCURRENT_JOBS_PER_USER'] || 2);
const MAX_RETRY_ATTEMPTS = 2;

export type GeminiExecutorFn = (args: {
  modelName: string;
  timeoutMs: number;
  blocks: Array<Record<string, unknown>>;
  requireFullScores: boolean;
}) => Promise<{ output_text?: string }>;

export async function ensureUploadDir(): Promise<void> {
  await fsp.mkdir(UPLOAD_TMP_DIR, { recursive: true });
}

export async function cleanupTempFile(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(UPLOAD_TMP_DIR + path.sep)) {
    return;
  }
  try {
    await fsp.unlink(resolved);
  } catch {
    // Already deleted
  }
}

export async function cleanupExpiredUploadsOnDisk(store: PersistenceStore): Promise<void> {
  try {
    const expired = await store.cleanupExpiredStagedUploads(Date.now());
    for (const item of expired) {
      await cleanupTempFile(item.filePath);
    }
  } catch {
    // Best-effort sweep
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export async function readFileHeaderBytes(filePath: string, length = 32): Promise<Buffer> {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Walks top-level ISO-BMFF boxes to validate structural integrity and extract duration from moov/mvhd.
 */
export async function inspectIsoBmffStructure(filePath: string): Promise<{
  validBoxes: boolean;
  durationSeconds: number;
}> {
  const stat = await fsp.stat(filePath);
  const fileSize = stat.size;
  const fh = await fsp.open(filePath, 'r');
  try {
    let offset = 0;
    let sawKnownBox = false;
    let durationSeconds = 0;
    const headerBuf = Buffer.alloc(16);

    while (offset + 8 <= fileSize) {
      const { bytesRead } = await fh.read(headerBuf, 0, 16, offset);
      if (bytesRead < 8) break;

      const size32 = headerBuf.readUInt32BE(0);
      const boxType = headerBuf.subarray(4, 8).toString('ascii');

      let boxSize = size32;
      let headerSize = 8;
      if (size32 === 1) {
        if (bytesRead < 16) return { validBoxes: false, durationSeconds: 0 };
        boxSize = Number(headerBuf.readBigUInt64BE(8));
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      }

      if (boxSize < headerSize || offset + boxSize > fileSize) {
        return { validBoxes: false, durationSeconds: 0 };
      }

      if (/^[\x20-\x7e]{4}$/.test(boxType)) {
        if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'].includes(boxType)) {
          sawKnownBox = true;
        }
      } else {
        return { validBoxes: false, durationSeconds: 0 };
      }

      if (boxType === 'moov') {
        const moovLen = Math.min(boxSize - headerSize, 25 * 1024 * 1024);
        const moovBuf = Buffer.alloc(moovLen);
        await fh.read(moovBuf, 0, moovLen, offset + headerSize);
        const duration = parseMvhdFromMoov(moovBuf);
        if (duration > 0) {
          durationSeconds = Math.round(duration * 100) / 100;
        }
      }

      offset += boxSize;
    }

    return {
      validBoxes: sawKnownBox && offset === fileSize,
      durationSeconds,
    };
  } finally {
    await fh.close();
  }
}

export async function extractMp4DurationSeconds(filePath: string): Promise<number> {
  const { durationSeconds } = await inspectIsoBmffStructure(filePath);
  return durationSeconds;
}

function parseMvhdFromMoov(moovBuf: Buffer): number {
  let cursor = 0;
  while (cursor + 8 <= moovBuf.length) {
    const size = moovBuf.readUInt32BE(cursor);
    const type = moovBuf.subarray(cursor + 4, cursor + 8).toString('ascii');
    if (size < 8 || cursor + size > moovBuf.length) break;

    if (type === 'mvhd' && cursor + 32 <= moovBuf.length) {
      const version = moovBuf.readUInt8(cursor + 8);
      if (version === 0 && cursor + 28 <= moovBuf.length) {
        const timescale = moovBuf.readUInt32BE(cursor + 20);
        const duration = moovBuf.readUInt32BE(cursor + 24);
        return timescale > 0 ? duration / timescale : 0;
      }
      if (version === 1 && cursor + 40 <= moovBuf.length) {
        const timescale = moovBuf.readUInt32BE(cursor + 28);
        const duration = Number(moovBuf.readBigUInt64BE(cursor + 32));
        return timescale > 0 ? duration / timescale : 0;
      }
    }
    cursor += size;
  }
  return 0;
}

export async function validateAndInspectStagedFile(params: {
  store: PersistenceStore;
  ownerUid: string;
  uploadId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  clientDurationSeconds?: number;
}): Promise<StagedUploadRecord> {
  const sanitizedFileName = sanitizeUploadFileName(params.fileName);
  const lowerName = sanitizedFileName.toLowerCase();
  const ext = lowerName.endsWith('.webm') ? '.webm' : lowerName.endsWith('.mov') ? '.mov' : '.mp4';
  const header = await readFileHeaderBytes(params.filePath, 16);
  if (!isValidVideoContainerHeader(header, ext)) {
    await cleanupTempFile(params.filePath);
    throw new Error('File header is not a valid MP4, MOV, or WebM video container.');
  }

  let parsedDuration = 0;
  if (ext !== '.webm') {
    const structure = await inspectIsoBmffStructure(params.filePath);
    if (!structure.validBoxes) {
      await cleanupTempFile(params.filePath);
      throw new Error('Malformed MP4/MOV container box structure rejected.');
    }
    parsedDuration = structure.durationSeconds;
  }

  const clientDur =
    Number.isFinite(params.clientDurationSeconds) && (params.clientDurationSeconds ?? 0) > 0
      ? Math.round((params.clientDurationSeconds ?? 0) * 100) / 100
      : 0;
  const durationSeconds = parsedDuration > 0 ? parsedDuration : clientDur;

  if (durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
    await cleanupTempFile(params.filePath);
    throw new Error(
      `Video duration (${Math.round(durationSeconds)}s) exceeds the ${MAX_VIDEO_DURATION_SECONDS}s limit.`
    );
  }

  const sha256 = await computeFileSha256(params.filePath);
  const format: VideoFormat = durationSeconds > 0 && durationSeconds <= 60 ? 'shorts' : 'long';
  const normalizedMime = (params.mimeType || '').split(';')[0].trim().toLowerCase();
  const resolvedMime =
    normalizedMime ||
    (ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'video/mp4');

  const record: StagedUploadRecord = {
    uploadId: params.uploadId,
    ownerUid: params.ownerUid,
    originalFileName: params.fileName.slice(0, 255),
    sanitizedFileName,
    filePath: params.filePath,
    mimeType: resolvedMime,
    sizeBytes: params.sizeBytes,
    sha256,
    durationSeconds,
    format,
    status: 'UPLOADED',
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + UPLOAD_TTL_MS,
  };

  await params.store.saveStagedUpload(record);
  await cleanupExpiredUploadsOnDisk(params.store);
  return record;
}

const ANALYSIS_SECTION_SCHEMA = {
  type: 'object',
  properties: {
    score: {
      type: ['integer', 'null'],
      minimum: 0,
      maximum: 100,
      description: 'Integer score on a 0 to 100 scale (never 0-10), or null if unavailable.',
    },
    summary: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    timestamped_observations: {
      type: 'array',
      items: { type: 'string' },
      description: 'Timestamped observations grounded strictly in observed evidence.',
    },
    actionable_feedback: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concrete, actionable fixes grounded in observed evidence.',
    },
    toReach100: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Up to 3 specific, actionable improvements when score < 100 and grounded in observed evidence (return [] if score === 100 or evidence is unavailable; never manufacture timestamps).',
    },
    epistemicType: {
      type: 'string',
      enum: ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE', 'UNAVAILABLE'],
    },
  },
  required: [
    'score',
    'summary',
    'findings',
    'timestamped_observations',
    'actionable_feedback',
    'toReach100',
    'epistemicType',
  ],
};

const FULL_MULTIMODAL_SECTION_SCHEMA = {
  type: 'object',
  properties: {
    score: {
      type: 'integer',
      minimum: 0,
      maximum: 100,
      description: 'Required integer score on a 0 to 100 scale (never 0-10 and never null).',
    },
    summary: {
      type: 'string',
      description: '1-2 sentence assessment grounded directly in observed video frames and audio.',
    },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific findings observed in the video/audio.',
    },
    timestamped_observations: {
      type: 'array',
      items: { type: 'string' },
      description: 'Timestamped observations formatted like "[00:02 - 00:08] Observed visual/audio event".',
    },
    actionable_feedback: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concrete editing, audio, visual, or delivery fixes for this dimension.',
    },
    toReach100: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Up to 3 specific, timestamped, actionable fixes showing how to improve toward 100/100 when score < 100 and grounded in actual evidence (return [] if score === 100). Never invent timestamps.',
    },
    epistemicType: {
      type: 'string',
      enum: ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE'],
    },
  },
  required: [
    'score',
    'summary',
    'findings',
    'timestamped_observations',
    'actionable_feedback',
    'toReach100',
    'epistemicType',
  ],
};

const EVIDENCE_SCHEMA = {
  type: 'object',
  properties: {
    timestamp: { type: 'string' },
    observation: { type: 'string' },
    category: {
      type: 'string',
      enum: ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE', 'UNAVAILABLE'],
    },
    severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
  },
  required: ['timestamp', 'observation', 'category'],
};

export function buildStructuredVideoAnalysisSchema(requireFullScores: boolean) {
  const sectionSchema = requireFullScores ? FULL_MULTIMODAL_SECTION_SCHEMA : ANALYSIS_SECTION_SCHEMA;
  return {
    type: 'object',
    properties: {
      video_metadata: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          duration_seconds: { type: 'number' },
          format: { type: 'string', enum: ['shorts', 'long'] },
          language: { type: 'string', enum: ['en', 'hi', 'hinglish'] },
          sha256: { type: 'string' },
          processing_mode: {
            type: 'string',
            enum: ['FULL_VIDEO_GEMINI', 'SAMPLED_FRAMES_FALLBACK', 'METADATA_ONLY'],
          },
        },
        required: ['title', 'duration_seconds', 'format', 'language', 'processing_mode'],
      },
      scene_analysis: sectionSchema,
      dialogue_analysis: sectionSchema,
      audio_analysis: sectionSchema,
      visual_quality: sectionSchema,
      editing_quality: sectionSchema,
      storytelling_quality: sectionSchema,
      hook_strength: sectionSchema,
      pacing_analysis: sectionSchema,
      subtitle_analysis: sectionSchema,
      improvement_suggestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            category: {
              type: 'string',
              enum: [
                'HOOK',
                'PACING',
                'DIALOGUE',
                'AUDIO',
                'VISUAL',
                'EDITING',
                'STORYTELLING',
                'SUBTITLES',
                'SEO',
              ],
            },
            severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
            timestamp: { type: 'string' },
            evidence: { type: 'string' },
            actionableFix: { type: 'string' },
            epistemicType: {
              type: 'string',
              enum: ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE', 'UNAVAILABLE'],
            },
          },
          required: ['id', 'title', 'category', 'severity', 'timestamp', 'evidence', 'actionableFix', 'epistemicType'],
        },
      },
      severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
      timestamps: { type: 'array', items: EVIDENCE_SCHEMA },
      evidence: { type: 'array', items: EVIDENCE_SCHEMA },
      confidence: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'UNAVAILABLE'] },
      limitations: { type: 'array', items: { type: 'string' } },
    },
    required: [
      'video_metadata',
      'scene_analysis',
      'dialogue_analysis',
      'audio_analysis',
      'visual_quality',
      'editing_quality',
      'storytelling_quality',
      'hook_strength',
      'pacing_analysis',
      'subtitle_analysis',
      'improvement_suggestions',
      'severity',
      'timestamps',
      'evidence',
      'confidence',
      'limitations',
    ],
  };
}

export const STRUCTURED_VIDEO_ANALYSIS_SCHEMA = buildStructuredVideoAnalysisSchema(false);

export interface AnalyzeVideoRequestParams {
  store: PersistenceStore;
  ownerUid: string;
  jobId: string;
  uploadId?: string;
  videoId: string;
  youtubeVideoId?: string;
  youtubeUrl?: string;
  title: string;
  description?: string;
  durationSeconds: number;
  format: VideoFormat;
  language: SupportedLanguage;
  targetRegion: TargetRegion;
  transcriptSnippet?: string;
  sampledFrames?: Array<{ timestamp: string; mimeType: string; base64Data: string }>;
  userApprovedExternalProcessing: boolean;
  geminiExecutor?: GeminiExecutorFn;
}

async function uploadLargeVideoToGeminiFiles(
  ai: GoogleGenAI,
  filePath: string,
  mimeType: string,
  displayName: string
): Promise<{ name: string; uri: string; mimeType: string }> {
  const uploaded = await ai.files.upload({
    file: filePath,
    config: {
      mimeType,
      displayName: displayName.slice(0, 120),
    },
  });

  if (!uploaded.name) {
    throw new Error('Gemini Files API did not return a file resource name.');
  }

  let current = uploaded;
  const deadline = Date.now() + 60_000;
  while (current.state === FileState.PROCESSING) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for Gemini Files API video processing.');
    }
    await new Promise((r) => setTimeout(r, 2000));
    current = await ai.files.get({ name: uploaded.name });
  }

  if (current.state === FileState.FAILED || !current.uri) {
    throw new Error(
      `Gemini Files API failed to process video (${current.state || 'UNKNOWN'}).`
    );
  }

  return {
    name: current.name || uploaded.name,
    uri: current.uri,
    mimeType: current.mimeType || mimeType,
  };
}

function buildAnalysisPromptText(params: {
  analyzeParams: AnalyzeVideoRequestParams;
  processingMode: AnalysisJobRecord['processingMode'];
  sourceDescription: string;
  stagedSha256?: string;
}): string {
  const { analyzeParams, processingMode, sourceDescription, stagedSha256 } = params;
  return [
    `Analyze this YouTube ${analyzeParams.format === 'shorts' ? 'Shorts (<=60s)' : 'Long-form'} video for a creator targeting ${analyzeParams.targetRegion} audiences in ${analyzeParams.language} language.`,
    `Processing mode: ${processingMode}.`,
    `Input source: ${sourceDescription}.`,
    `Title: ${analyzeParams.title}`,
    analyzeParams.durationSeconds > 0
      ? `Duration: ${analyzeParams.durationSeconds} seconds`
      : 'Duration: Not pre-measured — keep ALL timestamps strictly within the observed video bounds.',
    analyzeParams.description ? `Description: ${analyzeParams.description}` : '',
    analyzeParams.transcriptSnippet ? `Transcript / Dialogue excerpt:\n${analyzeParams.transcriptSnippet}` : '',
    stagedSha256 ? `SHA-256: ${stagedSha256}` : '',
    '',
    'CRITICAL EPISTEMIC & EVIDENCE INTEGRITY RULES:',
    '1. Distinguish DIRECTLY_MEASURED facts, AI_QUALITATIVE_JUDGMENT, ESTIMATE, and UNAVAILABLE.',
    '2. ALL numeric section scores MUST be integers on a 0 to 100 scale (or null when UNAVAILABLE). NEVER output decimals or 0-10 scores.',
    '3. When processing_mode is FULL_VIDEO_GEMINI, base every score, scene description, quote, audio check, and timestamp strictly on what is actually visible and audible in the video. Never invent timestamps or fabricate findings.',
    '4. For categories with score < 100, provide up to 3 specific `toReach100` improvements ONLY when genuinely supported by observed evidence (do NOT manufacture fixes or timestamps to satisfy a minimum count; return [] if score === 100 or evidence is unavailable).',
    '5. If processing_mode is SAMPLED_FRAMES_FALLBACK, disclose that continuous playback and audio inspection were NOT performed, and set audio_analysis.score to null with epistemicType "UNAVAILABLE" unless transcript/audio evidence was provided.',
    '6. If processing_mode is METADATA_ONLY, set scene_analysis.score, dialogue_analysis.score, audio_analysis.score, visual_quality.score, and editing_quality.score to null with epistemicType "UNAVAILABLE", and NEVER invent timestamps.',
    '7. Label every suggestion honestly with its epistemicType; keep each section summary concise (1-2 sentences, under 280 chars).',
  ]
    .filter(Boolean)
    .join('\n');
}

function isRetryableGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('rate') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('timeout') ||
    msg.includes('aborted')
  );
}

export async function runModularVideoAnalysis(
  params: AnalyzeVideoRequestParams
): Promise<AnalysisJobRecord> {
  const cfg = getServerConfig();
  const now = new Date().toISOString();
  const { store } = params;

  let staged: StagedUploadRecord | null = null;
  if (params.uploadId) {
    staged = await store.getStagedUpload(params.uploadId);
    if (!staged) {
      throw Object.assign(new Error('Staged upload not found or expired.'), { statusCode: 404 });
    }
    if (staged.ownerUid !== params.ownerUid) {
      throw Object.assign(new Error('Forbidden: You do not own this staged upload.'), {
        statusCode: 403,
      });
    }
  }

  const resolvedYoutubeId = extractYouTubeVideoId(params.youtubeVideoId || params.youtubeUrl || '');
  const dedupeKey = params.uploadId
    ? `upload:${params.uploadId}`
    : resolvedYoutubeId
      ? `yt:${resolvedYoutubeId}`
      : undefined;

  const initialJob: AnalysisJobRecord = {
    jobId: params.jobId,
    ownerUid: params.ownerUid,
    ...(params.uploadId ? { uploadId: params.uploadId } : {}),
    videoId: params.videoId,
    ...(resolvedYoutubeId ? { youtubeVideoId: resolvedYoutubeId } : {}),
    status: 'QUEUED',
    processingMode: 'METADATA_ONLY',
    modelUsed: GEMINI_FAST_MODEL,
    ...(staged?.sha256 ? { sourceSha256: staged.sha256 } : {}),
    attempts: 0,
    maxAttempts: MAX_RETRY_ATTEMPTS + 1,
    createdAt: now,
    updatedAt: now,
    expiresAt: Date.now() + JOB_TTL_MS,
  };

  try {
    await store.createQueuedJob(initialJob, {
      maxConcurrentPerUser: MAX_CONCURRENT_JOBS_PER_USER,
      dedupeKey,
    });
  } catch (err) {
    if (
      err instanceof PersistenceBlockedError ||
      err instanceof JobConflictError ||
      err instanceof QuotaExceededError
    ) {
      throw err;
    }
    throw err;
  }

  if (!params.userApprovedExternalProcessing) {
    const blocked = await store.transitionJobState(params.jobId, params.ownerUid, ['QUEUED'], {
      status: 'BLOCKED',
      blockedReason:
        'User approval is required before transmitting video frames, URLs, or files to external Gemini AI processing.',
    });
    return (
      blocked || {
        ...initialJob,
        status: 'BLOCKED',
        blockedReason: 'User approval is required.',
      }
    );
  }

  const usingCustomExecutor = Boolean(params.geminiExecutor);
  if (!usingCustomExecutor && (!cfg.geminiApiKey || cfg.geminiApiKey === 'MY_GEMINI_API_KEY')) {
    const blocked = await store.transitionJobState(params.jobId, params.ownerUid, ['QUEUED'], {
      status: 'BLOCKED',
      blockedReason: 'Missing GEMINI_API_KEY in Settings > Secrets.',
    });
    return (
      blocked || {
        ...initialJob,
        status: 'BLOCKED',
        blockedReason: 'Missing GEMINI_API_KEY in Settings > Secrets.',
      }
    );
  }

  await store.transitionJobState(params.jobId, params.ownerUid, ['QUEUED'], {
    status: 'PROCESSING',
    attempts: 1,
  });
  if (staged) {
    await store.updateStagedUploadStatus(staged.uploadId, params.ownerUid, 'PROCESSING');
  }

  const canonicalYoutubeUrl = resolvedYoutubeId ? buildCanonicalYouTubeWatchUrl(resolvedYoutubeId) : null;
  const ai = usingCustomExecutor
    ? null
    : new GoogleGenAI({
        apiKey: cfg.geminiApiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

  let processingMode: AnalysisJobRecord['processingMode'] = 'METADATA_ONLY';
  let sourceDescription = 'Title, description, and optional transcript metadata only';
  let usedYoutubeUri = false;
  let geminiRemoteFileName: string | null = null;
  const mediaBlocks: Array<Record<string, unknown>> = [];
  const forcedLimitations: string[] = [];
  let totalAttempts = 1;

  try {
    if (staged && fs.existsSync(staged.filePath)) {
      const effectiveMime =
        staged.mimeType === 'video/quicktime'
          ? 'video/mp4'
          : staged.mimeType || 'video/mp4';

      try {
        if (ai) {
          const uploadedFile = await uploadLargeVideoToGeminiFiles(
            ai,
            staged.filePath,
            effectiveMime,
            params.title
          );
          geminiRemoteFileName = uploadedFile.name;
          processingMode = 'FULL_VIDEO_GEMINI';
          sourceDescription = `Uploaded local video file via Gemini Files API (${uploadedFile.mimeType}, state ACTIVE)`;
          mediaBlocks.push({
            type: 'video',
            uri: uploadedFile.uri,
            mime_type: uploadedFile.mimeType,
          });
        } else {
          processingMode = 'FULL_VIDEO_GEMINI';
          sourceDescription = `Uploaded local video file (${effectiveMime})`;
          mediaBlocks.push({
            type: 'video',
            mime_type: effectiveMime,
            sha256: staged.sha256,
          });
        }
      } catch (filesErr) {
        if (staged.sizeBytes <= MAX_INLINE_GEMINI_BYTES) {
          const videoBuf = await fsp.readFile(staged.filePath);
          processingMode = 'FULL_VIDEO_GEMINI';
          sourceDescription = `Uploaded local video file (inline fallback: ${effectiveMime})`;
          mediaBlocks.push({
            type: 'video',
            mime_type: effectiveMime,
            data: videoBuf.toString('base64'),
          });
        } else if (params.sampledFrames && params.sampledFrames.length > 0) {
          processingMode = 'SAMPLED_FRAMES_FALLBACK';
          sourceDescription = `Sampled video frames (${params.sampledFrames.length} frames)`;
          forcedLimitations.push(
            `Gemini Files API upload unavailable (${filesErr instanceof Error ? filesErr.message : 'upload failed'}); analyzed ${params.sampledFrames.length} representative video frames instead. Continuous video and audio inspection was not performed.`
          );
          for (const frame of params.sampledFrames.slice(0, 8)) {
            mediaBlocks.push({
              type: 'image',
              mime_type: frame.mimeType || 'image/jpeg',
              data: frame.base64Data,
            });
          }
        } else {
          throw filesErr;
        }
      }
    } else if (canonicalYoutubeUrl) {
      processingMode = 'FULL_VIDEO_GEMINI';
      usedYoutubeUri = true;
      sourceDescription = `Direct YouTube video stream via fileUri (${canonicalYoutubeUrl})`;
      mediaBlocks.push({
        type: 'video',
        uri: canonicalYoutubeUrl,
      });
    } else if (params.sampledFrames && params.sampledFrames.length > 0) {
      processingMode = 'SAMPLED_FRAMES_FALLBACK';
      sourceDescription = `Sampled video frames (${params.sampledFrames.length} frames)`;
      forcedLimitations.push(
        `Analyzed ${params.sampledFrames.length} representative frames. Continuous scene-by-scene playback and audio waveform inspection were NOT performed.`
      );
      for (const frame of params.sampledFrames.slice(0, 8)) {
        mediaBlocks.push({
          type: 'image',
          mime_type: frame.mimeType || 'image/jpeg',
          data: frame.base64Data,
        });
      }
    } else {
      processingMode = 'METADATA_ONLY';
      forcedLimitations.push(
        'No local video file, YouTube URL, or frame samples were provided; analysis reflects metadata, title, description, and transcript only. Visual, dialogue, audio, and editing scores are marked UNAVAILABLE (null).'
      );
    }

    const invokeGemini = async (
      modelName: string,
      timeoutMs: number,
      blocks: Array<Record<string, unknown>>,
      requireFullScores: boolean
    ): Promise<{ output_text?: string }> => {
      if (params.geminiExecutor) {
        return params.geminiExecutor({ modelName, timeoutMs, blocks, requireFullScores });
      }
      if (!ai) {
        throw new Error('Gemini client unavailable.');
      }
      return ai.interactions.create(
        {
          model: modelName,
          input: blocks as never,
          system_instruction:
            'You are NOVA YOUTUBE AI, a strict, evidence-based YouTube video quality and retention analyst. Ground every finding and timestamp strictly in observed evidence; never fabricate scores, timestamps, or audio findings. Use 0-100 integers or null when unavailable.',
          ...(modelName === GEMINI_MODEL ? { generation_config: { thinking_level: 'low' } } : {}),
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: buildStructuredVideoAnalysisSchema(requireFullScores),
          },
        },
        { signal: AbortSignal.timeout(timeoutMs) }
      );
    };

    const runWithBackoffAndFallback = async (
      blocks: Array<Record<string, unknown>>,
      preferFast: boolean,
      timeoutMs: number,
      requireFullScores: boolean
    ) => {
      const primaryModel = preferFast ? GEMINI_FAST_MODEL : GEMINI_MODEL;
      const fallbackModel = preferFast ? GEMINI_MODEL : GEMINI_FAST_MODEL;
      let lastErr: unknown;

      for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
        totalAttempts = attempt + 1;
        const targetModel = attempt === MAX_RETRY_ATTEMPTS ? fallbackModel : primaryModel;
        try {
          const interaction = await invokeGemini(
            targetModel,
            timeoutMs,
            blocks,
            requireFullScores
          );
          return { interaction, modelUsed: targetModel };
        } catch (err) {
          lastErr = err;
          if (attempt < MAX_RETRY_ATTEMPTS && (isRetryableGeminiError(err) || attempt === 0)) {
            const backoffMs = Math.min(2000, 250 * 2 ** attempt);
            await new Promise((r) => setTimeout(r, backoffMs));
            continue;
          }
          break;
        }
      }
      throw lastErr;
    };

    const promptText = buildAnalysisPromptText({
      analyzeParams: params,
      processingMode,
      sourceDescription,
      stagedSha256: staged?.sha256,
    });
    const fullBlocks = [...mediaBlocks, { type: 'text', text: promptText }];

    const isFullMultimodal = processingMode === 'FULL_VIDEO_GEMINI';
    const preferFastModel = processingMode === 'METADATA_ONLY' || isFullMultimodal;
    const callTimeoutMs = isFullMultimodal ? 65_000 : 30_000;

    let interactionResult: { interaction: { output_text?: string }; modelUsed: string };
    try {
      interactionResult = await runWithBackoffAndFallback(
        fullBlocks,
        preferFastModel,
        callTimeoutMs,
        isFullMultimodal
      );
    } catch (videoErr) {
      if (usedYoutubeUri) {
        const reason = videoErr instanceof Error ? videoErr.message : 'YouTube URL inaccessible';
        processingMode = 'METADATA_ONLY';
        sourceDescription = 'Title, description, and transcript metadata only (YouTube stream unavailable)';
        forcedLimitations.push(
          `Direct YouTube video stream could not be inspected by Gemini (${reason}). Private, members-only, or age-restricted videos require uploading the .mp4/.mov/.webm file directly for scene, audio, and dialogue analysis.`
        );
        const fallbackPrompt = buildAnalysisPromptText({
          analyzeParams: params,
          processingMode: 'METADATA_ONLY',
          sourceDescription,
        });
        interactionResult = await runWithBackoffAndFallback(
          [{ type: 'text', text: fallbackPrompt }],
          true,
          30_000,
          false
        );
      } else {
        throw videoErr;
      }
    }

    const actualModelUsed = interactionResult.modelUsed;
    const rawText = interactionResult.interaction.output_text?.trim();
    if (!rawText) {
      throw new Error('Gemini returned an empty response.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('Malformed AI JSON response rejected.');
    }

    const validation = validateVideoAnalysisResponse(parsed);
    if (!validation.valid || !validation.data) {
      throw new Error(`Malformed AI response rejected: ${validation.errors.join('; ')}`);
    }

    const hasTranscriptOrAudio =
      processingMode === 'FULL_VIDEO_GEMINI' ||
      Boolean(params.transcriptSnippet && params.transcriptSnippet.trim().length > 0);

    const payload = enforceVideoAnalysisEvidenceIntegrity(validation.data, {
      processingMode,
      hasTranscriptOrAudio,
    });

    const analyzedAt = new Date().toISOString();
    const { sha256: _discardedSha, ...cleanVideoMeta } = payload.video_metadata;
    const observedDuration =
      params.durationSeconds > 0
        ? params.durationSeconds
        : Math.max(0, Math.round(Number(cleanVideoMeta.duration_seconds) || 0));
    const resolvedFormat: VideoFormat =
      params.durationSeconds > 0
        ? params.format
        : observedDuration > 0 && observedDuration <= 60
          ? 'shorts'
          : observedDuration > 60
            ? 'long'
            : params.format;
    payload.video_metadata = {
      ...cleanVideoMeta,
      title: params.title,
      duration_seconds: observedDuration,
      format: resolvedFormat,
      language: params.language,
      ...(staged?.sha256 ? { sha256: staged.sha256 } : {}),
      processing_mode: processingMode,
    };
    payload.limitations = Array.from(new Set([...forcedLimitations, ...payload.limitations])).slice(0, 10);

    const completed = await store.transitionJobState(
      params.jobId,
      params.ownerUid,
      ['PROCESSING', 'QUEUED'],
      {
        status: 'ANALYZED',
        processingMode,
        modelUsed: actualModelUsed,
        ...(staged?.sha256 ? { sourceSha256: staged.sha256 } : {}),
        attempts: totalAttempts,
        result: payload,
        updatedAt: analyzedAt,
      }
    );
    return (
      completed || {
        ...initialJob,
        status: 'ANALYZED',
        processingMode,
        modelUsed: actualModelUsed,
        ...(staged?.sha256 ? { sourceSha256: staged.sha256 } : {}),
        attempts: totalAttempts,
        result: payload,
        updatedAt: analyzedAt,
      }
    );
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Video analysis failed.';
    const failed = await store.transitionJobState(
      params.jobId,
      params.ownerUid,
      ['PROCESSING', 'QUEUED'],
      {
        status: 'FAILED',
        processingMode,
        attempts: totalAttempts,
        error: errorMessage,
      }
    );
    return (
      failed || {
        ...initialJob,
        status: 'FAILED',
        processingMode,
        attempts: totalAttempts,
        error: errorMessage,
        updatedAt: new Date().toISOString(),
      }
    );
  } finally {
    if (geminiRemoteFileName && ai) {
      await ai.files.delete({ name: geminiRemoteFileName }).catch(() => {});
    }
    if (staged) {
      await cleanupTempFile(staged.filePath);
      await store.deleteStagedUpload(staged.uploadId).catch(() => {});
    }
  }
}

export async function generateSeoWithGemini(params: {
  topic: string;
  format: VideoFormat;
  language: SupportedLanguage;
  targetRegion: TargetRegion;
  existingTitle?: string;
  seoExecutor?: (args: { modelName: string; timeoutMs: number }) => Promise<{ output_text?: string }>;
}) {
  const cfg = getServerConfig();
  if (!params.seoExecutor && (!cfg.geminiApiKey || cfg.geminiApiKey === 'MY_GEMINI_API_KEY')) {
    return {
      blocked: true,
      reason: 'Missing GEMINI_API_KEY in Settings > Secrets.',
    };
  }

  const ai = params.seoExecutor
    ? null
    : new GoogleGenAI({
        apiKey: cfg.geminiApiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

  const seoSchema = {
    type: 'object',
    properties: {
      titleOptions: { type: 'array', items: { type: 'string' } },
      hookScripts: { type: 'array', items: { type: 'string' } },
      descriptionTemplate: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      regionalNotes: { type: 'string' },
    },
    required: ['titleOptions', 'hookScripts', 'descriptionTemplate', 'tags', 'regionalNotes'],
  };

  const invokeSeo = async (modelName: string) => {
    if (params.seoExecutor) {
      return params.seoExecutor({ modelName, timeoutMs: 25_000 });
    }
    return ai!.interactions.create(
      {
        model: modelName,
        input: `Generate YouTube SEO metadata and 3-second opening hooks for a ${params.format} video about "${params.topic}" in language "${params.language}" targeting region "${params.targetRegion}". ${params.existingTitle ? `Current draft title: ${params.existingTitle}.` : ''} Keep suggestions concise and do not fabricate search volume numbers.`,
        system_instruction:
          'You are a YouTube SEO strategist for India and USA creators fluent in English, Hindi, and Hinglish. Never invent fake search volume or CTR percentages.',
        ...(modelName === GEMINI_MODEL ? { generation_config: { thinking_level: 'low' } } : {}),
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: seoSchema,
        },
      },
      { signal: AbortSignal.timeout(25_000) }
    );
  };

  let interaction;
  try {
    interaction = await invokeSeo(GEMINI_FAST_MODEL);
  } catch {
    await new Promise((r) => setTimeout(r, 300));
    interaction = await invokeSeo(GEMINI_MODEL);
  }

  const raw = interaction.output_text?.trim();
  if (!raw) throw new Error('Empty SEO response from Gemini.');
  return { blocked: false, data: JSON.parse(raw) };
}

export type { StructuredVideoAnalysisPayload };
