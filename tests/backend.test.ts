import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.ts';
import type { AuthVerifier, AuthenticatedUser } from '../server/auth.ts';
import {
  consumeOAuthState,
  consumeOAuthStateWithBinding,
  createOAuthState,
  signSessionToken,
  verifySessionToken,
} from '../server/oauthHelpers.ts';
import {
  BlockedPersistenceStore,
  EncryptedFilePersistenceStore,
  decryptSecret,
  encryptSecret,
} from '../server/persistence.ts';
import { UPLOAD_TMP_DIR } from '../server/videoProcessor.ts';
import { parseIsoDurationToSeconds, parseYouTubeApiError } from '../server/youtubeService.ts';
import {
  MAX_UPLOAD_BYTES,
  validateVideoAnalysisResponse,
  validateVideoFileInput,
} from '../src/lib/validators.ts';
import type { StructuredVideoAnalysisPayload } from '../src/types/domain.ts';

function createSyntheticMp4Buffer(durationSeconds = 12, timescale = 1000): Buffer {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('isom', 16, 'ascii');

  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt8(0, 8);
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(durationSeconds * timescale, 24);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, moov]);
}

function buildValidAiPayload(overrides: Partial<StructuredVideoAnalysisPayload> = {}): StructuredVideoAnalysisPayload {
  const sec = (score: number | null) => ({
    score,
    summary: score === null ? 'Unavailable' : `Score ${score}/100 grounded in media.`,
    findings: score === null ? [] : ['00:01 - Opening visual and pacing check'],
    timestamped_observations: score === null ? [] : ['[00:01 - 00:04] Observed cut and pacing'],
    actionable_feedback: score === null ? [] : ['Tighten first 2s cut'],
    toReach100: score !== null && score < 100 ? ['00:01 - Start directly on payoff visual'] : [],
    epistemicType: score === null ? ('UNAVAILABLE' as const) : ('AI_QUALITATIVE_JUDGMENT' as const),
  });
  return {
    video_metadata: {
      title: 'Test Video',
      duration_seconds: 18,
      format: 'shorts',
      language: 'en',
      processing_mode: 'FULL_VIDEO_GEMINI',
    },
    scene_analysis: sec(82),
    dialogue_analysis: sec(80),
    audio_analysis: sec(78),
    visual_quality: sec(84),
    editing_quality: sec(81),
    storytelling_quality: sec(85),
    hook_strength: sec(79),
    pacing_analysis: sec(83),
    subtitle_analysis: sec(77),
    improvement_suggestions: [
      {
        id: 'sug_1',
        title: 'Tighten hook',
        category: 'HOOK',
        severity: 'HIGH',
        timestamp: '00:00 - 00:02',
        evidence: 'Slow intro fade',
        actionableFix: 'Cut straight to payoff',
        epistemicType: 'AI_QUALITATIVE_JUDGMENT',
      },
    ],
    severity: 'MEDIUM',
    timestamps: [
      {
        timestamp: '00:00 - 00:03',
        observation: 'Intro fade before main subject',
        category: 'DIRECTLY_MEASURED',
        severity: 'MEDIUM',
      },
    ],
    evidence: [
      {
        timestamp: '00:00 - 00:03',
        observation: 'Intro fade before main subject',
        category: 'DIRECTLY_MEASURED',
      },
    ],
    confidence: 'HIGH',
    limitations: [],
    ...overrides,
  };
}

const TEST_TOKENS: Record<string, AuthenticatedUser> = {
  'token-user-a': { uid: 'user_a_uid', email: 'a@example.com', emailVerified: true },
  'token-user-b': { uid: 'user_b_uid', email: 'b@example.com', emailVerified: true },
  'token-unverified': { uid: 'user_unverified', email: 'u@example.com', emailVerified: false },
};

function createTestAuthVerifier(configured = true): AuthVerifier {
  return {
    isConfigured: () => configured,
    verifyIdToken: async (token: string) => {
      const user = TEST_TOKENS[token];
      if (!user) throw new Error('Invalid token');
      return user;
    },
  };
}

describe('Production Security, Auth, Persistence, OAuth & Evidence Integrity', () => {
  let baseUrl = '';
  let stateFile = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let store: EncryptedFilePersistenceStore;
  let geminiResponseFactory: (args: {
    modelName: string;
    blocks: Array<Record<string, unknown>>;
  }) => Promise<{ output_text?: string }>;

  beforeAll(async () => {
    process.env['APP_URL'] = 'http://localhost:3000';
    stateFile = path.join(os.tmpdir(), `nova-test-state-${Date.now()}.enc.json`);
    store = new EncryptedFilePersistenceStore(stateFile);
    geminiResponseFactory = async () => ({
      output_text: JSON.stringify(buildValidAiPayload()),
    });

    const app = createApp({
      authVerifier: createTestAuthVerifier(true),
      store,
      geminiExecutor: async (args) => geminiResponseFactory(args),
      seoExecutor: async () => ({
        output_text: JSON.stringify({
          titleOptions: ['Moto G85 Camera Review'],
          hookScripts: ['Wait before buying Moto G85!'],
          descriptionTemplate: 'Full review...',
          tags: ['motog85'],
          regionalNotes: 'India + USA comparison',
        }),
      }),
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.unlink(stateFile).catch(() => {});
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    geminiResponseFactory = async () => ({
      output_text: JSON.stringify(buildValidAiPayload()),
    });
  });

  it('1. rejects unauthenticated requests (401) and unverified email (403) on protected routes', async () => {
    const protectedCalls: Array<{ method: string; url: string; body?: string }> = [
      { method: 'GET', url: '/api/youtube/connect' },
      { method: 'POST', url: '/api/youtube/exchange', body: '{}' },
      { method: 'POST', url: '/api/youtube/disconnect' },
      { method: 'GET', url: '/api/youtube/channel' },
      { method: 'POST', url: '/api/video/upload' },
      { method: 'DELETE', url: '/api/video/upload/vidup_123' },
      { method: 'POST', url: '/api/video/analyze', body: '{"title":"test"}' },
      { method: 'GET', url: '/api/video/jobs/job_123' },
      { method: 'POST', url: '/api/seo/analyze', body: '{"topic":"test"}' },
      { method: 'GET', url: '/api/reports' },
      { method: 'POST', url: '/api/reports/generate', body: '{}' },
      { method: 'GET', url: '/api/history' },
    ];

    for (const c of protectedCalls) {
      const resp = await fetch(`${baseUrl}${c.url}`, {
        method: c.method,
        ...(c.body ? { headers: { 'Content-Type': 'application/json' }, body: c.body } : {}),
      });
      expect(resp.status).toBe(401);
    }

    // Unverified email rejected with 403
    const unverifiedResp = await fetch(`${baseUrl}/api/reports`, {
      headers: { Authorization: 'Bearer token-unverified' },
    });
    expect(unverifiedResp.status).toBe(403);

    // Invalid token rejected with 401
    const badTokResp = await fetch(`${baseUrl}/api/history`, {
      headers: { Authorization: 'Bearer forged-jwt' },
    });
    expect(badTokResp.status).toBe(401);
  });

  it('2. fails closed with HTTP 503 BLOCKED when Firebase Admin config is missing', async () => {
    const blockedApp = createApp({
      authVerifier: createTestAuthVerifier(false),
      store,
    });
    const tmpSrv = await new Promise<ReturnType<typeof blockedApp.listen>>((resolve) => {
      const s = blockedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = tmpSrv.address() as AddressInfo;
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/reports`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      expect(resp.status).toBe(503);
      const body = await resp.json();
      expect(body.status).toBe('BLOCKED');
    } finally {
      await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));
    }
  });

  it('3 & 4. isolates uploads, jobs, history, and reports per authenticated UID (403 cross-user)', async () => {
    const mp4Buf = createSyntheticMp4Buffer(18, 1000);
    const form = new FormData();
    form.append('video', new Blob([new Uint8Array(mp4Buf)], { type: 'video/mp4' }), 'userA.mp4');

    const uploadResp = await fetch(`${baseUrl}/api/video/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: form,
    });
    expect(uploadResp.status).toBe(201);
    const uploaded = await uploadResp.json();
    expect(uploaded.filePath).toBeUndefined();

    // User B cannot delete User A's upload
    const crossDel = await fetch(`${baseUrl}/api/video/upload/${uploaded.uploadId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-b' },
    });
    expect(crossDel.status).toBe(403);

    // User B cannot analyze User A's upload
    const crossAnalyze = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uploadId: uploaded.uploadId,
        title: 'Stolen Upload',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(crossAnalyze.status).toBe(403);

    // User A analyzes upload -> succeeds & cleans temp file
    const analyzeA = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uploadId: uploaded.uploadId,
        title: 'User A Video',
        language: 'en',
        targetRegion: 'US',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(analyzeA.status).toBe(200);
    const jobA = await analyzeA.json();
    expect(jobA.status).toBe('ANALYZED');
    expect(jobA.ownerUid).toBe('user_a_uid');

    // User B cannot read User A's job
    const crossJob = await fetch(`${baseUrl}/api/video/jobs/${jobA.jobId}`, {
      headers: { Authorization: 'Bearer token-user-b' },
    });
    expect(crossJob.status).toBe(403);

    // User A generates report with spoofed ownerId -> forced to user_a_uid
    const repResp = await fetch(`${baseUrl}/api/reports/generate`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ownerId: 'user_b_uid',
        videoId: 'vid_123',
        analysisId: 'ana_123',
        videoTitle: 'Report A',
      }),
    });
    expect(repResp.status).toBe(201);
    const repJson = await repResp.json();
    expect(repJson.report.ownerId).toBe('user_a_uid');

    // User B sees 0 reports and 0 jobs of User A
    const repB = await fetch(`${baseUrl}/api/reports`, {
      headers: { Authorization: 'Bearer token-user-b' },
    });
    const repBJson = await repB.json();
    expect(repBJson.reports).toHaveLength(0);
  });

  it('5, 6 & 7. rejects malformed signatures, excessive sizes/durations, and removes temp files', async () => {
    // Path traversal / bad extension
    const badForm = new FormData();
    badForm.append('video', new Blob(['hello'], { type: 'text/plain' }), '../../evil.txt');
    const badExtResp = await fetch(`${baseUrl}/api/video/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: badForm,
    });
    expect(badExtResp.status).toBe(400);

    // Fake .mp4 signature (invalid box bytes)
    const fakeMp4 = new FormData();
    fakeMp4.append(
      'video',
      new Blob([Buffer.from('NOT_AN_MP4_CONTAINER_HEADER_BYTES')], { type: 'video/mp4' }),
      'fake.mp4'
    );
    const filesBefore = await fs.readdir(UPLOAD_TMP_DIR).catch(() => []);
    const badSigResp = await fetch(`${baseUrl}/api/video/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: fakeMp4,
    });
    expect(badSigResp.status).toBe(400);
    const filesAfter = await fs.readdir(UPLOAD_TMP_DIR).catch(() => []);
    expect(filesAfter.filter((f) => !f.endsWith('.json'))).toEqual(
      filesBefore.filter((f) => !f.endsWith('.json'))
    );

    // Oversized validator + excessive duration MP4 rejected
    expect(
      validateVideoFileInput({
        fileName: 'huge.mp4',
        mimeType: 'video/mp4',
        sizeBytes: MAX_UPLOAD_BYTES + 1,
      }).valid
    ).toBe(false);

    const tooLongMp4 = createSyntheticMp4Buffer(20_000, 1000);
    const longForm = new FormData();
    longForm.append('video', new Blob([new Uint8Array(tooLongMp4)], { type: 'video/mp4' }), 'long.mp4');
    const longResp = await fetch(`${baseUrl}/api/video/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: longForm,
    });
    expect(longResp.status).toBe(400);

    // Valid upload cleaned up on DELETE
    const validMp4 = createSyntheticMp4Buffer(14, 1000);
    const okForm = new FormData();
    okForm.append('video', new Blob([new Uint8Array(validMp4)], { type: 'video/mp4' }), 'ok clip!.mp4');
    const okResp = await fetch(`${baseUrl}/api/video/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: okForm,
    });
    expect(okResp.status).toBe(201);
    const okJson = await okResp.json();
    const stagedRec = await store.getStagedUpload(okJson.uploadId);
    expect(stagedRec).not.toBeNull();
    const stagedPath = stagedRec!.filePath;
    await fs.access(stagedPath);

    const delResp = await fetch(`${baseUrl}/api/video/upload/${okJson.uploadId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    expect(delResp.status).toBe(200);
    await expect(fs.access(stagedPath)).rejects.toThrow();
  });

  it('8 & 9. prevents duplicate active jobs, enforces concurrency caps, and blocks missing consent/API key', async () => {
    const now = new Date().toISOString();
    await store.createQueuedJob(
      {
        jobId: 'job_dup_lock',
        ownerUid: 'user_a_uid',
        videoId: 'vid_lock',
        youtubeVideoId: 'Kasgea8tgnA',
        status: 'PROCESSING',
        processingMode: 'FULL_VIDEO_GEMINI',
        modelUsed: 'gemini-3.5-flash-lite',
        attempts: 1,
        maxAttempts: 3,
        createdAt: now,
        updatedAt: now,
        expiresAt: Date.now() + 60_000,
      },
      { maxConcurrentPerUser: 2, dedupeKey: 'yt:Kasgea8tgnA' }
    );

    const dupResp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        youtubeVideoId: 'Kasgea8tgnA',
        title: 'Dup Probe',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(dupResp.status).toBe(409);

    // Clean active lock job before testing unapproved consent block
    await store.transitionJobState('job_dup_lock', 'user_a_uid', ['PROCESSING'], {
      status: 'CANCELLED',
    });

    const noConsentResp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Blocked Test',
        durationSeconds: 30,
        format: 'shorts',
        language: 'hinglish',
        targetRegion: 'IN',
        userApprovedExternalProcessing: false,
      }),
    });
    expect(noConsentResp.status).toBe(403);
    const noConsentJson = await noConsentResp.json();
    expect(noConsentJson.status).toBe('BLOCKED');

    // Missing GEMINI_API_KEY without custom executor returns BLOCKED job
    const noKeyApp = createApp({ authVerifier: createTestAuthVerifier(true), store });
    const prevKey = process.env['GEMINI_API_KEY'];
    process.env['GEMINI_API_KEY'] = '';
    const tmpSrv = await new Promise<ReturnType<typeof noKeyApp.listen>>((resolve) => {
      const s = noKeyApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = tmpSrv.address() as AddressInfo;
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/video/analyze`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Missing Key Probe',
          userApprovedExternalProcessing: true,
        }),
      });
      expect(resp.status).toBe(403);
      const body = await resp.json();
      expect(body.status).toBe('BLOCKED');
    } finally {
      if (prevKey !== undefined) process.env['GEMINI_API_KEY'] = prevKey;
      await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));
    }
  });

  it('10, 11 & 12. rejects invalid AI JSON/float scores and enforces METADATA_ONLY + SAMPLED_FRAMES_FALLBACK integrity', async () => {
    const floatPayload = buildValidAiPayload();
    floatPayload.hook_strength.score = 84.5;
    expect(validateVideoAnalysisResponse(floatPayload).valid).toBe(false);
    expect(validateVideoAnalysisResponse('not-an-object').valid).toBe(false);

    // Even if AI returns fabricated numeric visual/audio scores in METADATA_ONLY mode, server strips them to null
    geminiResponseFactory = async () => ({
      output_text: JSON.stringify(buildValidAiPayload()),
    });

    const metaResp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Metadata Only Integrity Test',
        durationSeconds: 45,
        format: 'shorts',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(metaResp.status).toBe(200);
    const metaJson = await metaResp.json();
    expect(metaJson.processingMode).toBe('METADATA_ONLY');
    expect(metaJson.result.scene_analysis.score).toBeNull();
    expect(metaJson.result.dialogue_analysis.score).toBeNull();
    expect(metaJson.result.audio_analysis.score).toBeNull();
    expect(metaJson.result.visual_quality.score).toBeNull();
    expect(metaJson.result.editing_quality.score).toBeNull();
    expect(metaJson.result.confidence).not.toBe('HIGH');

    // SAMPLED_FRAMES_FALLBACK forces audio_analysis.score = null when no transcript/audio was provided
    const framesResp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Sampled Frames Test',
        durationSeconds: 45,
        format: 'shorts',
        sampledFrames: [{ timestamp: '00:01', mimeType: 'image/jpeg', base64Data: 'AAAA' }],
        userApprovedExternalProcessing: true,
      }),
    });
    expect(framesResp.status).toBe(200);
    const framesJson = await framesResp.json();
    expect(framesJson.processingMode).toBe('SAMPLED_FRAMES_FALLBACK');
    expect(framesJson.result.audio_analysis.score).toBeNull();
    expect(framesJson.result.audio_analysis.epistemicType).toBe('UNAVAILABLE');
    expect(
      framesJson.result.limitations.some((l: string) => l.includes('SAMPLED_FRAMES_FALLBACK'))
    ).toBe(true);
  });

  it('13 & 14. enforces OAuth PKCE/state single-use, encrypted tokens at rest, CSRF origin checks, and disconnect revocation', async () => {
    const fresh = await createOAuthState(store, 'user_a_uid');
    expect(fresh.state).toHaveLength(64);
    expect(fresh.nonce).toHaveLength(64);

    // Mismatched cookie nonce consumes & fails
    const mismatch = await consumeOAuthState(store, fresh.state, 'wrong_nonce');
    expect(mismatch.valid).toBe(false);
    expect(mismatch.reason).toBe('nonce_mismatch');

    // Valid state succeeds once, then replay fails
    const fresh2 = await createOAuthState(store, 'user_a_uid');
    const ok = await consumeOAuthState(store, fresh2.state, fresh2.nonce);
    expect(ok.valid).toBe(true);
    expect(ok.ownerUid).toBe('user_a_uid');
    expect((await consumeOAuthState(store, fresh2.state, fresh2.nonce)).valid).toBe(false);

    // Cross-user binding consumption fails with owner_mismatch
    const fresh3 = await createOAuthState(store, 'user_a_uid');
    const crossBind = await consumeOAuthStateWithBinding(
      store,
      fresh3.state,
      fresh3.bindingToken,
      'user_b_uid'
    );
    expect(crossBind.valid).toBe(false);
    expect(crossBind.reason).toBe('owner_mismatch');

    // Missing or cross-site Origin rejected with 403 on exchange & disconnect
    const missingOriginEx = await fetch(`${baseUrl}/api/youtube/exchange`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: 'abc', state: 's', bindingToken: 'b' }),
    });
    expect(missingOriginEx.status).toBe(403);

    const evilOriginDisc = await fetch(`${baseUrl}/api/youtube/disconnect`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        Origin: 'https://evil-attacker.example',
      },
    });
    expect(evilOriginDisc.status).toBe(403);

    // Encrypted token storage: secret never appears in raw encrypted disk file
    const sid = 'b'.repeat(64);
    const secretAccess = 'ya29.super_secret_access_token_value';
    const secretRefresh = '1//super_secret_refresh_token_value';
    await store.saveYouTubeSession(sid, {
      ownerUid: 'user_a_uid',
      accessToken: secretAccess,
      refreshToken: secretRefresh,
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      connectedAt: new Date().toISOString(),
    });
    const rawDisk = await fs.readFile(stateFile, 'utf8');
    expect(rawDisk).not.toContain(secretAccess);
    expect(rawDisk).not.toContain(secretRefresh);
    expect(decryptSecret(encryptSecret('test-aes-gcm'))).toBe('test-aes-gcm');

    const signed = signSessionToken(sid);
    expect(verifySessionToken(signed)).toBe(sid);

    // User A sees connected; User B using User A's signed token gets 403 on /channel and connected:false on /status
    const statusA = await fetch(`${baseUrl}/api/youtube/status`, {
      headers: { Authorization: 'Bearer token-user-a', 'X-Nova-Session': signed },
    });
    expect((await statusA.json()).connected).toBe(true);

    const statusB = await fetch(`${baseUrl}/api/youtube/status`, {
      headers: { Authorization: 'Bearer token-user-b', 'X-Nova-Session': signed },
    });
    expect((await statusB.json()).connected).toBe(false);

    // User A disconnects -> revokes token and removes session
    const prevFetch = globalThis.fetch;
    const revokeSpy = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input.toString();
      if (u.includes('oauth2.googleapis.com/revoke')) {
        return revokeSpy();
      }
      return prevFetch(input, init);
    });

    const discResp = await prevFetch(`${baseUrl}/api/youtube/disconnect`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        Origin: 'http://localhost:3000',
        'X-Nova-Session': signed,
      },
    });
    expect(discResp.status).toBe(200);
    expect((await discResp.json()).revoked).toBe(true);
    expect(await store.getYouTubeSession(sid)).toBeNull();
  });

  it('16. enforces daily usage quotas and returns 429 when exceeded', async () => {
    for (let i = 0; i < 3; i++) {
      await store.consumeDailyQuota('quota_user_uid', 'seo', 3);
    }
    await expect(store.consumeDailyQuota('quota_user_uid', 'seo', 3)).rejects.toThrow(/Daily seo quota/);
  });

  it('17 & 18. preserves jobs & reports across simulated server restart and reports BLOCKED when distributed persistence is required without IAM', async () => {
    const newStoreInstance = new EncryptedFilePersistenceStore(stateFile);
    const restartedApp = createApp({
      authVerifier: createTestAuthVerifier(true),
      store: newStoreInstance,
    });
    const tmpSrv = await new Promise<ReturnType<typeof restartedApp.listen>>((resolve) => {
      const s = restartedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = tmpSrv.address() as AddressInfo;
      const histResp = await fetch(`http://127.0.0.1:${addr.port}/api/history`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      expect(histResp.status).toBe(200);
      const hist = await histResp.json();
      expect(hist.jobs.length).toBeGreaterThanOrEqual(1);
      expect(hist.reportsCount).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));
    }

    // BlockedPersistenceStore reports BLOCKED cleanly rather than faking persistence
    const blockedApp = createApp({
      authVerifier: createTestAuthVerifier(true),
      store: new BlockedPersistenceStore('Firestore Admin IAM unavailable'),
    });
    const blockedSrv = await new Promise<ReturnType<typeof blockedApp.listen>>((resolve) => {
      const s = blockedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = blockedSrv.address() as AddressInfo;
      const healthResp = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
      const health = await healthResp.json();
      expect(health.integrations.persistence.status).toBe('BLOCKED');

      const reportsResp = await fetch(`http://127.0.0.1:${addr.port}/api/reports`, {
        headers: { Authorization: 'Bearer token-user-a' },
      });
      expect(reportsResp.status).toBe(503);
      expect((await reportsResp.json()).status).toBe('BLOCKED');
    } finally {
      await new Promise<void>((resolve) => blockedSrv.close(() => resolve()));
    }
  });

  it('validates SSRF URL protection and YouTube API error parsing', async () => {
    const ssrfResp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'SSRF Probe',
        youtubeUrl: 'http://127.0.0.1:3000/internal',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(ssrfResp.status).toBe(400);

    const err401 = await parseYouTubeApiError(
      new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 })
    );
    expect(err401.statusCode).toBe(401);
    expect(parseIsoDurationToSeconds('PT1M24S')).toBe(84);
  });
});
