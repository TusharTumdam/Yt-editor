import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileState, GoogleGenAI } from '@google/genai';
import {
  MAX_INLINE_GEMINI_BYTES,
  buildCanonicalYouTubeWatchUrl,
  extractYouTubeVideoId,
  isValidVideoContainerHeader,
  validateVideoAnalysisResponse,
} from '../src/lib/validators.ts';
import type {
  AnalysisStatus,
  StructuredVideoAnalysisPayload,
  SupportedLanguage,
  TargetRegion,
  VideoFormat,
} from '../src/types/domain.ts';
import { GEMINI_FAST_MODEL, GEMINI_MODEL, getServerConfig } from './config.ts';

export const UPLOAD_TMP_DIR = path.resolve(os.tmpdir(), 'nova-youtube-uploads');

export interface StagedUploadRecord {
  uploadId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  format: VideoFormat;
  status: AnalysisStatus;
  createdAt: string;
  expiresAt: number;
}

export interface AnalysisJobRecord {
  jobId: string;
  uploadId?: string;
  videoId: string;
  status: AnalysisStatus;
  processingMode: 'FULL_VIDEO_GEMINI' | 'SAMPLED_FRAMES_FALLBACK' | 'METADATA_ONLY';
  modelUsed: string;
  error?: string;
  blockedReason?: string;
  result?: StructuredVideoAnalysisPayload;
  createdAt: string;
  updatedAt: string;
}

const globalJobs = globalThis as typeof globalThis & {
  __novaStagedUploads?: Map<string, StagedUploadRecord>;
  __novaAnalysisJobs?: Map<string, AnalysisJobRecord>;
};

export const stagedUploads = (globalJobs.__novaStagedUploads ??= new Map<string, StagedUploadRecord>());
export const analysisJobs = (globalJobs.__novaAnalysisJobs ??= new Map<string, AnalysisJobRecord>());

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
 * Pure Node.js ISO-BMFF (MP4/MOV) duration extractor.
 * Walks top-level boxes without reading `mdat` payload into RAM,
 * locates `moov` -> `mvhd`, and computes duration = mvhd.duration / mvhd.timescale.
 */
export async function extractMp4DurationSeconds(filePath: string): Promise<number> {
  const stat = await fsp.stat(filePath);
  const fileSize = stat.size;
  const fh = await fsp.open(filePath, 'r');
  try {
    let offset = 0;
    const headerBuf = Buffer.alloc(16);

    while (offset + 8 <= fileSize) {
      const { bytesRead } = await fh.read(headerBuf, 0, 16, offset);
      if (bytesRead < 8) break;

      const size32 = headerBuf.readUInt32BE(0);
      const boxType = headerBuf.subarray(4, 8).toString('ascii');

      let boxSize = size32;
      let headerSize = 8;
      if (size32 === 1) {
        if (bytesRead < 16) break;
        const bigSize = Number(headerBuf.readBigUInt64BE(8));
        boxSize = bigSize;
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      }

      if (boxSize < headerSize || offset + boxSize > fileSize) {
        break;
      }

      if (boxType === 'moov') {
        // Guard against pathological moov boxes > 25MB
        const moovLen = Math.min(boxSize - headerSize, 25 * 1024 * 1024);
        const moovBuf = Buffer.alloc(moovLen);
        await fh.read(moovBuf, 0, moovLen, offset + headerSize);
        const duration = parseMvhdFromMoov(moovBuf);
        if (duration > 0) return Math.round(duration * 100) / 100;
        break;
      }

      offset += boxSize;
    }
    return 0;
  } finally {
    await fh.close();
  }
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
  uploadId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  clientDurationSeconds?: number;
}): Promise<StagedUploadRecord> {
  const lowerName = params.fileName.toLowerCase();
  const ext = lowerName.endsWith('.webm') ? '.webm' : lowerName.endsWith('.mov') ? '.mov' : '.mp4';
  const header = await readFileHeaderBytes(params.filePath, 16);
  if (!isValidVideoContainerHeader(header, ext)) {
    await cleanupTempFile(params.filePath);
    throw new Error('File header is not a valid MP4, MOV, or WebM video container.');
  }

  const sha256 = await computeFileSha256(params.filePath);
  const parsedDuration = ext === '.webm' ? 0 : await extractMp4DurationSeconds(params.filePath);
  const durationSeconds =
    parsedDuration > 0
      ? parsedDuration
      : Number.isFinite(params.clientDurationSeconds) && (params.clientDurationSeconds ?? 0) > 0
        ? Math.round((params.clientDurationSeconds ?? 0) * 100) / 100
        : 0;

  const format: VideoFormat = durationSeconds > 0 && durationSeconds <= 60 ? 'shorts' : 'long';
  const normalizedMime = (params.mimeType || '').split(';')[0].trim().toLowerCase();
  const resolvedMime =
    normalizedMime ||
    (ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'video/mp4');

  const record: StagedUploadRecord = {
    uploadId: params.uploadId,
    filePath: params.filePath,
    fileName: params.fileName,
    mimeType: resolvedMime,
    sizeBytes: params.sizeBytes,
    sha256,
    durationSeconds,
    format,
    status: 'UPLOADED',
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + 60 * 60 * 1000,
  };

  stagedUploads.set(params.uploadId, record);
  return record;
}

const ANALYSIS_SECTION_SCHEMA = {
  type: 'object',
  properties: {
    score: {
      type: ['number', 'null'],
      minimum: 0,
      maximum: 100,
      description: 'Integer score on a 0 to 100 scale (e.g., 78, never 0-10), or null if unavailable.',
    },
    summary: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    timestamped_observations: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific timestamped observations formatted like "[00:02 - 00:08] Observation..."',
    },
    actionable_feedback: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concrete, actionable fixes for this specific quality dimension.',
    },
    toReach100: {
      type: 'array',
      items: { type: 'string' },
      description:
        '2-3 specific, timestamped, actionable fixes showing exactly how to raise this category to 100/100 whenever score < 100 (empty array only if score === 100).',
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
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Required integer score on a 0 to 100 scale (e.g., 78, never 0-10 and never null).',
    },
    summary: {
      type: 'string',
      description: '1-2 sentence assessment grounded directly in observed video frames and audio.',
    },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: '2-3 specific findings observed in the video/audio.',
    },
    timestamped_observations: {
      type: 'array',
      items: { type: 'string' },
      description: '2-3 timestamped observations formatted like "[00:02 - 00:08] Specific visual/audio event".',
    },
    actionable_feedback: {
      type: 'array',
      items: { type: 'string' },
      description: '1-3 concrete editing, audio, visual, or delivery fixes for this dimension.',
    },
    toReach100: {
      type: 'array',
      items: { type: 'string' },
      description:
        '2-3 specific, timestamped, actionable fixes showing exactly how to reach 100/100 in this category whenever score is below 100 (empty array only if score === 100).',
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
              enum: ['HOOK', 'PACING', 'DIALOGUE', 'AUDIO', 'VISUAL', 'EDITING', 'STORYTELLING', 'SUBTITLES', 'SEO'],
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
      : 'Duration: Not pre-measured — determine exact total duration directly from the video stream and keep ALL timestamps strictly within [00:00, actual end].',
    analyzeParams.description ? `Description: ${analyzeParams.description}` : '',
    analyzeParams.transcriptSnippet ? `Transcript / Dialogue excerpt:\n${analyzeParams.transcriptSnippet}` : '',
    stagedSha256 ? `SHA-256: ${stagedSha256}` : '',
    '',
    'CRITICAL EPISTEMIC & COMPLETENESS RULES:',
    '1. Distinguish DIRECTLY_MEASURED facts, AI_QUALITATIVE_JUDGMENT, ESTIMATE, and UNAVAILABLE.',
    '2. ALL numeric section scores MUST be integers on a 0 to 100 scale (e.g., 78, 84). NEVER output 0-10 scores like 8.5.',
    '3. When processing_mode is FULL_VIDEO_GEMINI, watch and listen to the attached video file or YouTube stream directly. Base EVERY score, scene description, spoken quote, audio check, timestamp, and fix strictly on what is actually visible and audible in THIS exact video—never guess or fabricate timestamps beyond the video duration, and NEVER output "N/A - metadata only".',
    '4. For EVERY ONE of the 9 categories (hook_strength, pacing_analysis, storytelling_quality, scene_analysis, dialogue_analysis, audio_analysis, visual_quality, editing_quality, subtitle_analysis) whose score is below 100, you MUST populate `toReach100` with AT LEAST 2 and up to 3 distinct, specific, timestamped, actionable fixes (never fewer than 2 items when score < 100) showing the creator exactly what to change to reach 100/100 (e.g., "[00:00 - 00:03] Cut the 2s fade-in and start directly on the punchline with bold kinetic text"). Return [] only if score is exactly 100.',
    '5. If processing_mode is SAMPLED_FRAMES_FALLBACK, NEVER claim continuous scene-by-scene analysis; set audio_analysis.score to null unless transcript/audio evidence is present, and state limitations honestly.',
    '6. If processing_mode is METADATA_ONLY, set scene_analysis.score, dialogue_analysis.score, audio_analysis.score, visual_quality.score, and editing_quality.score to null with epistemicType "UNAVAILABLE".',
    '7. Provide 3-6 concrete top-level timestamped evidence items (e.g. "00:00 - 00:03") grounded only in what was actually observed in the video/audio.',
    '8. Tailor hook, pacing, dialogue, and subtitle guidance to India/USA retention patterns and Hindi/Hinglish/English viewer expectations.',
    '9. Keep each section summary concise (1-2 sentences, under 280 characters) and provide 4-6 sharp improvement_suggestions.',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function runModularVideoAnalysis(
  params: AnalyzeVideoRequestParams
): Promise<AnalysisJobRecord> {
  const cfg = getServerConfig();
  const now = new Date().toISOString();

  if (!params.userApprovedExternalProcessing) {
    const blocked: AnalysisJobRecord = {
      jobId: params.jobId,
      uploadId: params.uploadId,
      videoId: params.videoId,
      status: 'BLOCKED',
      processingMode: 'METADATA_ONLY',
      modelUsed: GEMINI_MODEL,
      blockedReason:
        'User approval is required before transmitting video frames, URLs, or files to external Gemini AI processing.',
      createdAt: now,
      updatedAt: now,
    };
    analysisJobs.set(params.jobId, blocked);
    return blocked;
  }

  if (!cfg.geminiApiKey || cfg.geminiApiKey === 'MY_GEMINI_API_KEY') {
    const blocked: AnalysisJobRecord = {
      jobId: params.jobId,
      uploadId: params.uploadId,
      videoId: params.videoId,
      status: 'BLOCKED',
      processingMode: 'METADATA_ONLY',
      modelUsed: GEMINI_MODEL,
      blockedReason: 'Missing GEMINI_API_KEY in Settings > Secrets.',
      createdAt: now,
      updatedAt: now,
    };
    analysisJobs.set(params.jobId, blocked);
    return blocked;
  }

  const staged = params.uploadId ? stagedUploads.get(params.uploadId) : undefined;
  const resolvedYoutubeId = extractYouTubeVideoId(params.youtubeVideoId || params.youtubeUrl || '');
  const canonicalYoutubeUrl = resolvedYoutubeId ? buildCanonicalYouTubeWatchUrl(resolvedYoutubeId) : null;

  const ai = new GoogleGenAI({
    apiKey: cfg.geminiApiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  let processingMode: AnalysisJobRecord['processingMode'] = 'METADATA_ONLY';
  let sourceDescription = 'Title, description, and optional transcript metadata only';
  let usedYoutubeUri = false;
  let geminiRemoteFileName: string | null = null;
  const mediaBlocks: Array<Record<string, unknown>> = [];
  const forcedLimitations: string[] = [];

  try {
    if (staged && fs.existsSync(staged.filePath)) {
      const effectiveMime =
        staged.mimeType === 'video/quicktime'
          ? 'video/mp4'
          : staged.mimeType || 'video/mp4';

      try {
        // Upload local video (.mp4 / .mov / .webm) via Gemini Files API and poll until ACTIVE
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
            `Gemini Files API upload unavailable (${filesErr instanceof Error ? filesErr.message : 'upload failed'}); analyzed ${params.sampledFrames.length} representative video frames instead. Audio waveform inspection was not performed.`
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
        `Analyzed ${params.sampledFrames.length} representative frames. Full continuous scene-by-scene and audio waveform inspection was not performed.`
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
        'No local video file, YouTube URL, or frame samples were provided; analysis reflects metadata, title, description, and transcript only. Scene, dialogue, audio, visual, and editing scores are marked UNAVAILABLE (null).'
      );
    }

    const invokeGemini = async (
      modelName: string,
      timeoutMs: number,
      blocks: Array<Record<string, unknown>>,
      requireFullScores: boolean
    ) => {
      return ai.interactions.create(
        {
          model: modelName,
          input: blocks as never,
          system_instruction:
            'You are NOVA YOUTUBE AI, a strict, evidence-based YouTube video quality and retention analyst. When a video file or YouTube URL is attached, analyze actual visual scenes, spoken dialogue, audio mix, visual sharpness/framing, and editing cuts directly. Never output "N/A - metadata only" when video input is present, and always use 0-100 integer scores. Output concise, strictly valid JSON matching the schema.',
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

    const runWithModelFallback = async (
      blocks: Array<Record<string, unknown>>,
      preferFast: boolean,
      timeoutMs: number,
      requireFullScores: boolean
    ) => {
      const primaryModel = preferFast ? GEMINI_FAST_MODEL : GEMINI_MODEL;
      const fallbackModel = preferFast ? GEMINI_MODEL : GEMINI_FAST_MODEL;
      let modelUsed = primaryModel;
      let interaction;
      try {
        interaction = await invokeGemini(primaryModel, timeoutMs, blocks, requireFullScores);
      } catch (primaryErr) {
        modelUsed = fallbackModel;
        try {
          interaction = await invokeGemini(fallbackModel, timeoutMs, blocks, requireFullScores);
        } catch {
          throw primaryErr;
        }
      }
      return { interaction, modelUsed };
    };

    const promptText = buildAnalysisPromptText({
      analyzeParams: params,
      processingMode,
      sourceDescription,
      stagedSha256: staged?.sha256,
    });
    const fullBlocks = [...mediaBlocks, { type: 'text', text: promptText }];

    // Gemini 3.5 Flash Lite processes both Files API video URIs (~1.5s) and YouTube URLs (~10-29s)
    // reliably within request timeouts, with GEMINI_MODEL as automatic fallback.
    const isFullMultimodal = processingMode === 'FULL_VIDEO_GEMINI';
    const preferFastModel = processingMode === 'METADATA_ONLY' || isFullMultimodal;
    const callTimeoutMs = isFullMultimodal ? 65_000 : 30_000;

    let interactionResult: { interaction: Awaited<ReturnType<typeof invokeGemini>>; modelUsed: string };
    try {
      interactionResult = await runWithModelFallback(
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
        interactionResult = await runWithModelFallback(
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

    const parsed = JSON.parse(rawText) as unknown;
    const validation = validateVideoAnalysisResponse(parsed);
    if (!validation.valid || !validation.data) {
      throw new Error(`Malformed AI response rejected: ${validation.errors.join('; ')}`);
    }

    const payload = validation.data;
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
      const sec = payload[key];
      if (sec.score !== null && sec.score < 100) {
        const existing = Array.isArray(sec.toReach100) ? [...sec.toReach100] : [];
        if (existing.length < 2) {
          const extras = [...(sec.actionable_feedback || []), ...(sec.findings || [])].filter(
            (candidate) =>
              candidate.trim().length > 0 &&
              !existing.some((cur) => cur.toLowerCase().includes(candidate.slice(0, 24).toLowerCase()))
          );
          for (const extra of extras) {
            if (existing.length >= 2) break;
            existing.push(extra);
          }
        }
        sec.toReach100 = existing.slice(0, 3);
      } else if (sec.score === 100) {
        sec.toReach100 = [];
      }
    }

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

    const completed: AnalysisJobRecord = {
      jobId: params.jobId,
      uploadId: params.uploadId,
      videoId: params.videoId,
      status: 'ANALYZED',
      processingMode,
      modelUsed: actualModelUsed,
      result: payload,
      createdAt: now,
      updatedAt: new Date().toISOString(),
    };
    analysisJobs.set(params.jobId, completed);
    return completed;
  } catch (err) {
    const failed: AnalysisJobRecord = {
      jobId: params.jobId,
      uploadId: params.uploadId,
      videoId: params.videoId,
      status: 'FAILED',
      processingMode,
      modelUsed: GEMINI_MODEL,
      error: err instanceof Error ? err.message : 'Video analysis failed.',
      createdAt: now,
      updatedAt: new Date().toISOString(),
    };
    analysisJobs.set(params.jobId, failed);
    return failed;
  } finally {
    if (geminiRemoteFileName) {
      await ai.files.delete({ name: geminiRemoteFileName }).catch(() => {});
    }
    if (staged) {
      await cleanupTempFile(staged.filePath);
      stagedUploads.delete(staged.uploadId);
    }
  }
}

export async function generateSeoWithGemini(params: {
  topic: string;
  format: VideoFormat;
  language: SupportedLanguage;
  targetRegion: TargetRegion;
  existingTitle?: string;
}) {
  const cfg = getServerConfig();
  if (!cfg.geminiApiKey || cfg.geminiApiKey === 'MY_GEMINI_API_KEY') {
    return {
      blocked: true,
      reason: 'Missing GEMINI_API_KEY in Settings > Secrets.',
    };
  }

  const ai = new GoogleGenAI({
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

  const invokeSeo = (modelName: string) =>
    ai.interactions.create(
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

  let interaction;
  try {
    interaction = await invokeSeo(GEMINI_FAST_MODEL);
  } catch {
    interaction = await invokeSeo(GEMINI_MODEL);
  }

  const raw = interaction.output_text?.trim();
  if (!raw) throw new Error('Empty SEO response from Gemini.');
  return { blocked: false, data: JSON.parse(raw) };
}
