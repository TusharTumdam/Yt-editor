import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractMp4DurationSeconds } from '../server/videoProcessor.ts';
import { buildVideoComparison } from '../src/lib/comparisonEngine.ts';
import {
  buildReportFromAnalysis,
  buildReportPdfDocument,
  serializeReportToJson,
} from '../src/lib/reportExport.ts';
import {
  buildCanonicalYouTubeWatchUrl,
  computeEvidenceBasedOverallScore,
  extractYouTubeVideoId,
  isValidMp4OrMovHeader,
  isValidVideoContainerHeader,
  validateVideoAnalysisResponse,
  validateVideoFileInput,
} from '../src/lib/validators.ts';
import type { StructuredVideoAnalysisPayload, Video, VideoAnalysis } from '../src/types/domain.ts';

function makeValidSection(score: number | null = 75) {
  return {
    score,
    summary: 'Observed crisp pacing across opening 5 seconds.',
    findings: ['Quick visual transition at 00:02'],
    ...(score !== null && score < 100
      ? {
          toReach100: [
            '00:00-00:03: Tighten opening frame and deliver the core tension immediately.',
            '00:12-00:18: Cut the dead pause and insert relevant B-roll overlay.',
          ],
        }
      : { toReach100: [] }),
    epistemicType: score === null ? ('UNAVAILABLE' as const) : ('AI_QUALITATIVE_JUDGMENT' as const),
  };
}

function makeValidAnalysisPayload(): StructuredVideoAnalysisPayload {
  return {
    video_metadata: {
      title: 'Budget 5G Phone Comparison',
      duration_seconds: 48,
      format: 'shorts',
      language: 'hinglish',
      processing_mode: 'FULL_VIDEO_GEMINI',
    },
    scene_analysis: makeValidSection(78),
    dialogue_analysis: makeValidSection(82),
    audio_analysis: makeValidSection(74),
    visual_quality: makeValidSection(80),
    editing_quality: makeValidSection(76),
    storytelling_quality: makeValidSection(79),
    hook_strength: makeValidSection(85),
    pacing_analysis: makeValidSection(77),
    subtitle_analysis: makeValidSection(71),
    improvement_suggestions: [
      {
        id: 'sug_1',
        title: 'Increase subtitle contrast in first 3 seconds',
        category: 'SUBTITLES',
        severity: 'MEDIUM',
        timestamp: '00:00 - 00:03',
        evidence: 'White caption text overlaps bright background wall.',
        actionableFix: 'Add semi-opaque dark pill behind Hinglish captions.',
        epistemicType: 'AI_QUALITATIVE_JUDGMENT',
      },
    ],
    severity: 'MEDIUM',
    timestamps: [
      {
        timestamp: '00:00 - 00:03',
        observation: 'Direct problem statement hook delivered immediately.',
        category: 'AI_QUALITATIVE_JUDGMENT',
      },
    ],
    evidence: [
      {
        timestamp: '00:02',
        observation: 'Measured 48-second Shorts runtime.',
        category: 'DIRECTLY_MEASURED',
      },
    ],
    confidence: 'HIGH',
    limitations: ['Post-publish CTR unavailable before YouTube upload.'],
  };
}

describe('Domain Validators, Metadata Extraction, Comparison Engine & Report Export', () => {
  it('validates MP4 and MOV extensions, MIME types, sizes, and container headers', () => {
    expect(
      validateVideoFileInput({ fileName: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 1024 }).valid
    ).toBe(true);
    expect(
      validateVideoFileInput({ fileName: 'clip.MOV', mimeType: 'video/quicktime', sizeBytes: 2048 }).valid
    ).toBe(true);
    expect(
      validateVideoFileInput({ fileName: 'clip.webm', mimeType: 'video/webm', sizeBytes: 4096 }).valid
    ).toBe(true);
    expect(
      validateVideoFileInput({ fileName: 'malware.exe', mimeType: 'application/octet-stream', sizeBytes: 500 }).valid
    ).toBe(false);
    expect(
      validateVideoFileInput({ fileName: 'empty.mp4', mimeType: 'video/mp4', sizeBytes: 0 }).valid
    ).toBe(false);
    expect(
      validateVideoFileInput({
        fileName: 'huge.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 600 * 1024 * 1024,
      }).valid
    ).toBe(false);

    const validHeader = Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
    const invalidHeader = Buffer.from('hello world!!');
    expect(isValidMp4OrMovHeader(validHeader)).toBe(true);
    expect(isValidMp4OrMovHeader(invalidHeader)).toBe(false);
    expect(isValidVideoContainerHeader(webmHeader, '.webm')).toBe(true);
    expect(isValidVideoContainerHeader(invalidHeader, '.webm')).toBe(false);
  });

  it('extracts valid YouTube IDs across URL formats and rejects non-YouTube SSRF URLs', () => {
    expect(extractYouTubeVideoId('Kasgea8tgnA')).toBe('Kasgea8tgnA');
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeVideoId('https://youtube.com/shorts/Kasgea8tgnA?feature=share')).toBe('Kasgea8tgnA');
    expect(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(buildCanonicalYouTubeWatchUrl('Kasgea8tgnA')).toBe('https://www.youtube.com/watch?v=Kasgea8tgnA');

    // SSRF & malformed rejections
    expect(extractYouTubeVideoId('http://169.254.169.254/latest/meta-data')).toBeNull();
    expect(extractYouTubeVideoId('https://evil.example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(extractYouTubeVideoId('file:///etc/passwd')).toBeNull();
    expect(extractYouTubeVideoId('not-a-valid-id')).toBeNull();
  });

  it('extracts MP4 duration directly from mvhd box without loading mdat into RAM', async () => {
    const ftyp = Buffer.alloc(20);
    ftyp.writeUInt32BE(20, 0);
    ftyp.write('ftyp', 4, 'ascii');
    ftyp.write('isom', 8, 'ascii');

    // mdat dummy payload (4096 bytes)
    const mdat = Buffer.alloc(4096);
    mdat.writeUInt32BE(4096, 0);
    mdat.write('mdat', 4, 'ascii');

    const mvhd = Buffer.alloc(108);
    mvhd.writeUInt32BE(108, 0);
    mvhd.write('mvhd', 4, 'ascii');
    mvhd.writeUInt32BE(600, 20); // timescale = 600
    mvhd.writeUInt32BE(27000, 24); // duration = 45 seconds

    const moov = Buffer.alloc(8 + 108);
    moov.writeUInt32BE(moov.length, 0);
    moov.write('moov', 4, 'ascii');
    mvhd.copy(moov, 8);

    const tmpPath = path.join(os.tmpdir(), 'nova_mvhd_test.mp4');
    await fs.writeFile(tmpPath, Buffer.concat([ftyp, mdat, moov]));
    try {
      const dur = await extractMp4DurationSeconds(tmpPath);
      expect(dur).toBe(45);
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  });

  it('validates structured AI responses including toReach100 and rejects malformed payloads', () => {
    const validPayload = makeValidAnalysisPayload();
    const ok = validateVideoAnalysisResponse(validPayload);
    expect(ok.valid).toBe(true);
    expect(computeEvidenceBasedOverallScore(validPayload)).toBeGreaterThan(70);

    const badToReach100 = {
      ...validPayload,
      hook_strength: { ...validPayload.hook_strength, toReach100: [123 as unknown as string] },
    };
    expect(validateVideoAnalysisResponse(badToReach100).valid).toBe(false);

    const malformed = { ...validPayload, hook_strength: { score: 150, summary: '' } };
    const bad = validateVideoAnalysisResponse(malformed);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
  });

  it('compares unpublished draft vs published video without conflating unpublished and live metrics', () => {
    const now = new Date().toISOString();
    const draft: Video = {
      id: 'vid_draft',
      ownerId: 'u1',
      source: 'upload',
      title: 'Draft v2',
      durationSeconds: 45,
      format: 'shorts',
      language: 'hinglish',
      uploadStatus: 'ANALYZED',
      createdAt: now,
      updatedAt: now,
    };
    const published: Video = {
      id: 'vid_pub',
      ownerId: 'u1',
      source: 'youtube',
      youtubeVideoId: 'abc123',
      title: 'Published Hit',
      durationSeconds: 42,
      format: 'shorts',
      language: 'hinglish',
      uploadStatus: 'ANALYZED',
      viewCount: 54000,
      createdAt: now,
      updatedAt: now,
    };
    const draftAna: VideoAnalysis = {
      id: 'ana_draft',
      ownerId: 'u1',
      videoId: 'vid_draft',
      version: 1,
      status: 'ANALYZED',
      modelUsed: 'gemini-4-hydrogen',
      processingMode: 'FULL_VIDEO_GEMINI',
      overallScore: 81,
      confidence: 'HIGH',
      summary: 'Strong hook',
      limitations: [],
      improvementSuggestions: [],
      createdAt: now,
      updatedAt: now,
    };
    const pubAna: VideoAnalysis = {
      ...draftAna,
      id: 'ana_pub',
      videoId: 'vid_pub',
      overallScore: 73,
      improvementSuggestions: [
        {
          id: 's1',
          title: 'Weak audio',
          category: 'AUDIO',
          severity: 'HIGH',
          timestamp: '00:05',
          evidence: 'Wind noise',
          actionableFix: 'Apply high-pass filter',
          epistemicType: 'AI_QUALITATIVE_JUDGMENT',
        },
      ],
    };

    const cmp = buildVideoComparison({
      ownerId: 'u1',
      targetVideo: draft,
      targetAnalysis: draftAna,
      baselineVideo: published,
      baselineAnalysis: pubAna,
    });
    expect(cmp.comparisonType).toBe('unpublished_vs_published');
    expect(cmp.limitations.some((l) => l.includes('unpublished draft'))).toBe(true);
    expect(cmp.improvementsMade.some((i) => i.includes('audio'))).toBe(true);
  });

  it('builds and exports reports in both JSON and valid PDF format', () => {
    const payload = makeValidAnalysisPayload();
    const now = new Date().toISOString();
    const analysis: VideoAnalysis = {
      id: 'ana_rep',
      ownerId: 'u1',
      videoId: 'vid_rep',
      version: 1,
      status: 'ANALYZED',
      modelUsed: 'gemini-4-hydrogen',
      processingMode: 'FULL_VIDEO_GEMINI',
      overallScore: 78.2,
      confidence: 'HIGH',
      summary: 'Solid structure',
      hookStrength: payload.hook_strength,
      pacingAnalysis: payload.pacing_analysis,
      improvementSuggestions: payload.improvement_suggestions,
      evidence: payload.evidence,
      limitations: payload.limitations,
      createdAt: now,
      updatedAt: now,
    };

    const report = buildReportFromAnalysis({
      ownerId: 'u1',
      videoTitle: 'Budget 5G Phone Comparison',
      analysis,
    });

    const jsonStr = serializeReportToJson(report);
    const parsed = JSON.parse(jsonStr);
    expect(parsed.report.videoTitle).toBe('Budget 5G Phone Comparison');

    const pdf = buildReportPdfDocument(report);
    const pdfBytes = pdf.output('arraybuffer');
    const header = Buffer.from(pdfBytes).subarray(0, 5).toString('ascii');
    expect(header).toBe('%PDF-');
  });

  it('persists and isolates records across repository CRUD with IndexedDB fallback', async () => {
    // Provide a lightweight spec-compliant IndexedDB shim for Node test verification
    const stores = new Map<string, Map<string, Record<string, unknown>>>();
    const fakeIndexedDb = {
      open: () => {
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: (name: string) => stores.has(name) },
          createObjectStore: (name: string) => {
            if (!stores.has(name)) stores.set(name, new Map());
            return { createIndex: () => {} };
          },
          transaction: (col: string) => {
            const tx: Record<string, unknown> = {};
            const map = stores.get(col) ?? new Map<string, Record<string, unknown>>();
            stores.set(col, map);
            return {
              objectStore: () => ({
                put: (rec: Record<string, unknown>) => {
                  const r: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    map.set(String(rec['id']), rec);
                    r.result = rec;
                    (r.onsuccess as (() => void) | undefined)?.();
                    (tx.oncomplete as (() => void) | undefined)?.();
                  });
                  return r;
                },
                get: (id: string) => {
                  const r: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    r.result = map.get(id);
                    (r.onsuccess as (() => void) | undefined)?.();
                    (tx.oncomplete as (() => void) | undefined)?.();
                  });
                  return r;
                },
                delete: (id: string) => {
                  const r: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    map.delete(id);
                    (r.onsuccess as (() => void) | undefined)?.();
                    (tx.oncomplete as (() => void) | undefined)?.();
                  });
                  return r;
                },
                index: () => ({
                  getAll: (range: { onlyValue?: string }) => {
                    const r: Record<string, unknown> = {};
                    queueMicrotask(() => {
                      r.result = Array.from(map.values()).filter(
                        (item) => item['ownerId'] === range.onlyValue
                      );
                      (r.onsuccess as (() => void) | undefined)?.();
                      (tx.oncomplete as (() => void) | undefined)?.();
                    });
                    return r;
                  },
                }),
              }),
              set oncomplete(fn: () => void) {
                tx.oncomplete = fn;
              },
            };
          },
          close: () => {},
        };
        queueMicrotask(() => {
          req.result = db;
          (req.onupgradeneeded as (() => void) | undefined)?.();
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    };
    (globalThis as Record<string, unknown>)['indexedDB'] = fakeIndexedDb;
    (globalThis as Record<string, unknown>)['IDBKeyRange'] = {
      only: (val: string) => ({ onlyValue: val }),
    };

    const { runPersistenceRoundTripTest, saveRecord, listRecords, deleteRecord } = await import(
      '../src/services/db/repository.ts'
    );

    const roundTrip = await runPersistenceRoundTripTest();
    expect(roundTrip.status).toBe('PASS');

    const now = new Date().toISOString();
    await saveRecord('videos', {
      id: 'vid_persist_check',
      ownerId: 'local_creator',
      source: 'upload',
      title: 'Persistence Check Video',
      durationSeconds: 42,
      format: 'shorts',
      language: 'hi',
      uploadStatus: 'UPLOADED',
      createdAt: now,
      updatedAt: now,
    });
    const list = await listRecords('videos', 10);
    expect(list.some((v) => v.id === 'vid_persist_check')).toBe(true);
    await deleteRecord('videos', 'vid_persist_check');
  });
});
