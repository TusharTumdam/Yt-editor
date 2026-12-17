import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.ts';
import {
  consumeOAuthState,
  consumeOAuthStateWithBinding,
  createOAuthState,
  saveYouTubeSession,
  signSessionToken,
  verifySessionToken,
} from '../server/oauthHelpers.ts';
import { parseIsoDurationToSeconds, parseYouTubeApiError } from '../server/youtubeService.ts';

function createSyntheticMp4Buffer(durationSeconds = 12, timescale = 1000): Buffer {
  // ftyp box (20 bytes)
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('isom', 16, 'ascii');

  // mvhd box (version 0, 108 bytes total: 8 header + 100 body)
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt8(0, 8); // version 0
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(durationSeconds * timescale, 24);

  // moov container (8 + 108 = 116 bytes)
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, moov]);
}

describe('Backend API, OAuth State, YouTube Errors & Upload Staging', () => {
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;

  beforeAll(async () => {
    const app = createApp();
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
  });

  it('GET /api/health returns valid sanitized status without exposing secrets', async () => {
    const resp = await fetch(`${baseUrl}/api/health`);
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(['ok', 'degraded']).toContain(body.status);
    expect(body.integrations.gemini).toBeDefined();
    expect(body.integrations.youtubeOAuth).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('AIza');
    expect(JSON.stringify(body)).not.toContain('YOUTUBE_CLIENT_SECRET=');
  });

  it('OAuth state validation rejects missing, forged, mismatched, and replayed states', () => {
    const { state, nonce, codeVerifier } = createOAuthState();
    expect(state).toHaveLength(64);
    expect(nonce).toHaveLength(64);
    expect(codeVerifier.length).toBeGreaterThan(20);

    // Mismatched cookie nonce must fail with reason
    const mismatch = consumeOAuthState(state, 'wrong_nonce');
    expect(mismatch.valid).toBe(false);
    expect(mismatch.reason).toBe('nonce_mismatch');

    // Missing cookie nonce must fail with missing_cookie reason
    const missingCookie = consumeOAuthState('some_state', undefined);
    expect(missingCookie.valid).toBe(false);
    expect(missingCookie.reason).toBe('missing_cookie');

    // Note: above lookup consumed state as single-use, so re-mint for valid check
    const fresh = createOAuthState();
    const ok = consumeOAuthState(fresh.state, fresh.nonce);
    expect(ok.valid).toBe(true);
    expect(ok.codeVerifier).toBe(fresh.codeVerifier);

    // Replay of same state must fail
    expect(consumeOAuthState(fresh.state, fresh.nonce).valid).toBe(false);
  });

  it('supports binding-verified OAuth handoff and signed session headers when iframe cookies are blocked', async () => {
    const fresh = createOAuthState();
    // Cookie-less callback with a real pending state delegates safely to opener via OAUTH_CODE_CALLBACK
    const cbResp = await fetch(`${baseUrl}/api/youtube/callback?code=auth_code_123&state=${fresh.state}`);
    expect(cbResp.status).toBe(200);
    const cbHtml = await cbResp.text();
    expect(cbHtml).toContain('OAUTH_CODE_CALLBACK');
    expect(cbHtml).toContain('auth_code_123');

    // Forged bindingToken must be rejected
    const badExchange = await fetch(`${baseUrl}/api/youtube/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'auth_code_123',
        state: fresh.state,
        bindingToken: 'wrong_binding_token',
      }),
    });
    expect(badExchange.status).toBe(400);

    // Valid bindingToken verifies cleanly
    const fresh2 = createOAuthState();
    const bindingCheck = consumeOAuthStateWithBinding(fresh2.state, fresh2.bindingToken);
    expect(bindingCheck.valid).toBe(true);
    expect(bindingCheck.codeVerifier).toBe(fresh2.codeVerifier);

    // Signed session token works on X-Nova-Session header and rejects tampering
    const sid = 'a'.repeat(64);
    saveYouTubeSession(sid, {
      accessToken: 'tok_test',
      expiresAt: Date.now() + 60_000,
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      connectedAt: new Date().toISOString(),
    });
    const signed = signSessionToken(sid);
    expect(verifySessionToken(signed)).toBe(sid);
    expect(verifySessionToken(`${sid}.${'0'.repeat(64)}`)).toBeNull();

    const statusResp = await fetch(`${baseUrl}/api/youtube/status`, {
      headers: { 'X-Nova-Session': signed },
    });
    expect(statusResp.status).toBe(200);
    const statusJson = await statusResp.json();
    expect(statusJson.connected).toBe(true);
  });

  it('GET /api/youtube/callback rejects forged/unknown state without cookie', async () => {
    const resp = await fetch(`${baseUrl}/api/youtube/callback?code=fake&state=forged`);
    expect(resp.status).toBe(400);
    const html = await resp.text();
    expect(html).toContain('OAUTH_AUTH_ERROR');
  });

  it('YouTube API error parser and protected route handle missing credentials / unauthorized honestly', async () => {
    const err401 = await parseYouTubeApiError(
      new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 })
    );
    expect(err401.statusCode).toBe(401);
    expect(err401.code).toBe('UNAUTHORIZED');

    const err403 = await parseYouTubeApiError(
      new Response(
        JSON.stringify({
          error: { message: 'Quota exceeded', errors: [{ reason: 'quotaExceeded' }] },
        }),
        { status: 403 }
      )
    );
    expect(err403.statusCode).toBe(403);
    expect(err403.code).toBe('quotaExceeded');

    expect(parseIsoDurationToSeconds('PT1M24S')).toBe(84);
    expect(parseIsoDurationToSeconds('PT59S')).toBe(59);

    const chResp = await fetch(`${baseUrl}/api/youtube/channel`);
    expect([401, 503]).toContain(chResp.status);
  });

  it('POST /api/video/upload validates MP4 container, extracts SHA-256 & duration, and cleans up on DELETE', async () => {
    // 1. Reject non-MP4/MOV extension
    const badForm = new FormData();
    badForm.append('video', new Blob(['not a video'], { type: 'text/plain' }), 'notes.txt');
    const badResp = await fetch(`${baseUrl}/api/video/upload`, { method: 'POST', body: badForm });
    expect(badResp.status).toBe(400);

    // 2. Accept valid synthetic MP4 and verify metadata + cleanup
    const tmpFile = path.join(os.tmpdir(), 'test_synthetic.mp4');
    const mp4Buf = createSyntheticMp4Buffer(18, 1000);
    await fs.writeFile(tmpFile, mp4Buf);
    try {
      const form = new FormData();
      form.append('video', new Blob([new Uint8Array(mp4Buf)], { type: 'video/mp4' }), 'demo_short.mp4');
      const uploadResp = await fetch(`${baseUrl}/api/video/upload`, { method: 'POST', body: form });
      expect(uploadResp.status).toBe(201);
      const uploaded = await uploadResp.json();
      expect(uploaded.status).toBe('UPLOADED');
      expect(uploaded.sha256).toHaveLength(64);
      expect(uploaded.durationSeconds).toBe(18);
      expect(uploaded.format).toBe('shorts');

      const delResp = await fetch(`${baseUrl}/api/video/upload/${uploaded.uploadId}`, {
        method: 'DELETE',
      });
      expect(delResp.status).toBe(200);

      // 3. Accept valid WebM EBML container
      const webmBuf = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
      const webmForm = new FormData();
      webmForm.append('video', new Blob([new Uint8Array(webmBuf)], { type: 'video/webm' }), 'clip.webm');
      webmForm.append('durationSeconds', '14');
      const webmResp = await fetch(`${baseUrl}/api/video/upload`, { method: 'POST', body: webmForm });
      expect(webmResp.status).toBe(201);
      const webmJson = await webmResp.json();
      expect(webmJson.mimeType).toBe('video/webm');
      expect(webmJson.durationSeconds).toBe(14);
      await fetch(`${baseUrl}/api/video/upload/${webmJson.uploadId}`, { method: 'DELETE' });
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });

  it('POST /api/video/analyze blocks execution when user approval is not granted', async () => {
    const resp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Test Draft',
        durationSeconds: 30,
        format: 'shorts',
        language: 'hinglish',
        targetRegion: 'IN',
        userApprovedExternalProcessing: false,
      }),
    });
    expect(resp.status).toBe(403);
    const body = await resp.json();
    expect(body.status).toBe('BLOCKED');
  });

  it('POST /api/video/analyze rejects invalid or non-YouTube SSRF URLs with 400', async () => {
    const resp = await fetch(`${baseUrl}/api/video/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'SSRF Probe',
        youtubeUrl: 'http://127.0.0.1:3000/internal',
        durationSeconds: 30,
        format: 'shorts',
        language: 'en',
        targetRegion: 'US',
        userApprovedExternalProcessing: true,
      }),
    });
    expect(resp.status).toBe(400);
    const body = await resp.json();
    expect(body.status).toBe('FAILED');
    expect(body.error).toContain('Invalid YouTube');
  });

  it('POST /api/reports/generate and GET /api/history persist server job/report records', async () => {
    const genResp = await fetch(`${baseUrl}/api/reports/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'vid_1',
        analysisId: 'ana_1',
        videoTitle: 'Moto G85 Camera Test',
        overallScore: 78,
        strengths: ['Clear Hindi-English hook'],
      }),
    });
    expect(genResp.status).toBe(201);

    const histResp = await fetch(`${baseUrl}/api/history`);
    expect(histResp.status).toBe(200);
    const hist = await histResp.json();
    expect(hist.reportsCount).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/youtube/video-info rejects invalid YouTube IDs with 400', async () => {
    const badResp = await fetch(`${baseUrl}/api/youtube/video-info?videoId=not_valid`);
    expect(badResp.status).toBe(400);
    const json = await badResp.json();
    expect(json.error).toContain('Invalid YouTube');
  });
});

