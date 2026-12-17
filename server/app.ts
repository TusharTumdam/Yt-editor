import crypto from 'node:crypto';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import {
  MAX_UPLOAD_BYTES,
  computeEvidenceBasedOverallScore,
  extractYouTubeVideoId,
  sanitizeId,
  validateVideoFileInput,
} from '../src/lib/validators.ts';
import type { Report } from '../src/types/domain.ts';
import { getHealthStatus, getServerConfig } from './config.ts';
import {
  SESSION_COOKIE_NAME,
  SESSION_HEADER_NAME,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  consumeOAuthStateWithBinding,
  createOAuthState,
  deleteYouTubeSession,
  getRedirectUri,
  getYouTubeSession,
  hasValidPendingState,
  isAllowedRequestOrigin,
  renderOAuthCallbackCodeExchangeHtml,
  renderOAuthCallbackHtml,
  saveYouTubeSession,
  signSessionToken,
  verifySessionToken,
} from './oauthHelpers.ts';
import { createRateLimiter } from './rateLimit.ts';
import {
  UPLOAD_TMP_DIR,
  analysisJobs,
  cleanupTempFile,
  ensureUploadDir,
  generateSeoWithGemini,
  runModularVideoAnalysis,
  stagedUploads,
  validateAndInspectStagedFile,
} from './videoProcessor.ts';
import {
  GOOGLE_AUTHORIZE_URL,
  YOUTUBE_LEAST_PRIVILEGE_SCOPES,
  YouTubeApiError,
  ensureFreshAccessToken,
  exchangeYouTubeCodeForTokens,
  fetchAuthenticatedChannel,
  fetchChannelAnalytics,
  fetchChannelVideos,
  fetchSingleYouTubeVideoMetadata,
  revokeGoogleToken,
} from './youtubeService.ts';

const globalReportStore = globalThis as typeof globalThis & {
  __novaServerReports?: Report[];
};
const serverReports = (globalReportStore.__novaServerReports ??= []);

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

const STATE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/api/youtube',
};

function resolveSessionIdFromRequest(req: Request): string | undefined {
  const cookieSid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  if (cookieSid && getYouTubeSession(cookieSid)) {
    return cookieSid;
  }
  const headerToken = req.header(SESSION_HEADER_NAME);
  const verifiedSid = verifySessionToken(headerToken);
  if (verifiedSid && getYouTubeSession(verifiedSid)) {
    return verifiedSid;
  }
  return cookieSid;
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));
  app.use(cookieParser());

  const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120 });
  app.use('/api', apiLimiter);

  // 1. Health & configuration status (sanitized; never exposes secrets)
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json(getHealthStatus());
  });

  // 2. YouTube OAuth 2.0 Connect URL + state nonce cookie & popup binding token
  app.get('/api/youtube/connect', (_req: Request, res: Response) => {
    const cfg = getServerConfig();
    if (!cfg.youtubeClientId || !cfg.youtubeClientSecret) {
      res.status(503).json({
        status: 'BLOCKED',
        error: 'YouTube OAuth credentials are not configured on the server.',
        missingVars: [
          ...(!cfg.youtubeClientId ? ['YOUTUBE_CLIENT_ID'] : []),
          ...(!cfg.youtubeClientSecret ? ['YOUTUBE_CLIENT_SECRET'] : []),
        ],
        redirectUri: getRedirectUri('/api/youtube/callback'),
      });
      return;
    }

    const { state, nonce, bindingToken, codeChallenge } = createOAuthState();
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_OPTIONS,
      maxAge: 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      client_id: cfg.youtubeClientId,
      redirect_uri: getRedirectUri('/api/youtube/callback'),
      response_type: 'code',
      scope: YOUTUBE_LEAST_PRIVILEGE_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
    });

    res.json({
      status: 'READY',
      url: `${GOOGLE_AUTHORIZE_URL}?${params.toString()}`,
      state,
      bindingToken,
      scopes: YOUTUBE_LEAST_PRIVILEGE_SCOPES,
      redirectUri: getRedirectUri('/api/youtube/callback'),
    });
  });

  // 3. YouTube OAuth 2.0 Callback (register both with and without trailing slash)
  app.get(['/api/youtube/callback', '/api/youtube/callback/'], async (req: Request, res: Response) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookieNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_OPTIONS);

    // Embedded preview fallback: when third-party cookies are blocked in an iframe,
    // delegate code exchange to the exact opener tab via bindingToken instead of failing.
    if (!error && code && !cookieNonce && hasValidPendingState(state)) {
      res.type('html').send(renderOAuthCallbackCodeExchangeHtml(code, state!));
      return;
    }

    const stateCheck = consumeOAuthState(state, cookieNonce);
    if (error || !code || !stateCheck.valid || !stateCheck.codeVerifier) {
      const detailedError =
        error ||
        (stateCheck.reason === 'missing_cookie'
          ? 'Browser blocked the OAuth state cookie inside the embedded preview. Open the app directly in a new tab and click Connect My YouTube Channel again.'
          : 'Invalid or expired OAuth state. Please try connecting again.');
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, detailedError));
      return;
    }

    try {
      const tokens = await exchangeYouTubeCodeForTokens({
        code,
        codeVerifier: stateCheck.codeVerifier,
      });

      const sessionId = crypto.randomBytes(32).toString('hex');
      saveYouTubeSession(sessionId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        connectedAt: new Date().toISOString(),
      });

      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OAuth token exchange failed';
      console.error('[YouTube OAuth Callback Error]', msg);
      res.status(500).type('html').send(renderOAuthCallbackHtml(false, msg));
    }
  });

  // 3b. Binding-verified server-side code exchange for cookie-blocked iframe previews
  app.post('/api/youtube/exchange', async (req: Request, res: Response) => {
    if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }

    const body = req.body as { code?: unknown; state?: unknown; bindingToken?: unknown };
    const code = typeof body?.code === 'string' ? body.code : undefined;
    const state = typeof body?.state === 'string' ? body.state : undefined;
    const bindingToken = typeof body?.bindingToken === 'string' ? body.bindingToken : undefined;

    const stateCheck = consumeOAuthStateWithBinding(state, bindingToken);
    if (!code || !stateCheck.valid || !stateCheck.codeVerifier) {
      res.status(400).json({
        error: 'Invalid or expired OAuth binding state. Please click Connect My YouTube Channel again.',
        reason: stateCheck.reason || 'missing_code',
      });
      return;
    }

    try {
      const tokens = await exchangeYouTubeCodeForTokens({
        code,
        codeVerifier: stateCheck.codeVerifier,
      });

      const sessionId = crypto.randomBytes(32).toString('hex');
      const connectedAt = new Date().toISOString();
      saveYouTubeSession(sessionId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        connectedAt,
      });

      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      res.json({
        ok: true,
        connected: true,
        sessionToken: signSessionToken(sessionId),
        scopes: tokens.scope.split(' '),
        connectedAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OAuth token exchange failed';
      console.error('[YouTube OAuth Exchange Error]', msg);
      res.status(500).json({ error: msg });
    }
  });

  // 4. YouTube OAuth session status
  app.get('/api/youtube/status', (req: Request, res: Response) => {
    const cfg = getServerConfig();
    const configured = Boolean(cfg.youtubeClientId && cfg.youtubeClientSecret);
    const sid = resolveSessionIdFromRequest(req);
    const session = getYouTubeSession(sid);

    res.json({
      configured,
      connected: Boolean(session),
      status: !configured ? 'BLOCKED' : session ? 'CONNECTED' : 'DISCONNECTED',
      scopes: session ? session.scope.split(' ') : [],
      connectedAt: session?.connectedAt ?? null,
      expiresAt: session?.expiresAt ?? null,
      missingVars: [
        ...(!cfg.youtubeClientId ? ['YOUTUBE_CLIENT_ID'] : []),
        ...(!cfg.youtubeClientSecret ? ['YOUTUBE_CLIENT_SECRET'] : []),
      ],
    });
  });

  // 5. YouTube OAuth disconnect & token revocation
  app.post('/api/youtube/disconnect', async (req: Request, res: Response) => {
    if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }

    const sid = resolveSessionIdFromRequest(req);
    const session = getYouTubeSession(sid);
    let revoked = false;

    if (session) {
      revoked = await revokeGoogleToken(session.refreshToken || session.accessToken);
      deleteYouTubeSession(sid);
    }

    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    res.json({ ok: true, revoked });
  });

  // Helper to resolve valid YouTube access token for protected YouTube API routes
  async function resolveYouTubeAccessToken(req: Request, res: Response): Promise<string | null> {
    const cfg = getServerConfig();
    if (!cfg.youtubeClientId || !cfg.youtubeClientSecret) {
      res.status(503).json({
        status: 'BLOCKED',
        error: 'YouTube Data API / OAuth credentials are not configured.',
        missingVars: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
      });
      return null;
    }

    const sid = resolveSessionIdFromRequest(req);
    const session = getYouTubeSession(sid);
    if (!session || !sid) {
      res.status(401).json({
        status: 'DISCONNECTED',
        error: 'No active YouTube channel session. Connect your YouTube channel via OAuth first.',
      });
      return null;
    }

    try {
      return await ensureFreshAccessToken(sid, session);
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        res.status(err.statusCode).json({ status: 'UNAUTHORIZED', error: err.message, code: err.code });
        return null;
      }
      res.status(401).json({ status: 'UNAUTHORIZED', error: 'YouTube session expired.' });
      return null;
    }
  }

  // 6. Authenticated YouTube channel lookup
  app.get('/api/youtube/channel', async (req: Request, res: Response) => {
    const accessToken = await resolveYouTubeAccessToken(req, res);
    if (!accessToken) return;

    try {
      const channel = await fetchAuthenticatedChannel(accessToken);
      res.json({ status: 'READY', channel });
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        res.status(err.statusCode).json({ status: 'ERROR', error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ status: 'ERROR', error: 'Failed to retrieve YouTube channel metadata.' });
    }
  });

  // 7. Authenticated YouTube uploaded videos list
  app.get('/api/youtube/videos', async (req: Request, res: Response) => {
    const accessToken = await resolveYouTubeAccessToken(req, res);
    if (!accessToken) return;

    try {
      const channel = await fetchAuthenticatedChannel(accessToken);
      const maxResults = Number(req.query['maxResults'] || 25);
      const videos = await fetchChannelVideos(accessToken, channel.uploadsPlaylistId, maxResults);
      res.json({ status: 'READY', channelId: channel.youtubeChannelId, videos });
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        res.status(err.statusCode).json({ status: 'ERROR', error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ status: 'ERROR', error: 'Failed to retrieve YouTube video list.' });
    }
  });

  // 8. Authenticated YouTube Analytics API query
  app.get('/api/youtube/analytics', async (req: Request, res: Response) => {
    const accessToken = await resolveYouTubeAccessToken(req, res);
    if (!accessToken) return;

    const endDate =
      typeof req.query['endDate'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['endDate'])
        ? req.query['endDate']
        : new Date().toISOString().slice(0, 10);
    const startDate =
      typeof req.query['startDate'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['startDate'])
        ? req.query['startDate']
        : new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    try {
      const analytics = await fetchChannelAnalytics(accessToken, startDate, endDate);
      res.json({ status: 'READY', startDate, endDate, ...analytics });
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        res.status(err.statusCode).json({
          status: err.statusCode === 403 ? 'BLOCKED' : 'ERROR',
          error: err.message,
          code: err.code,
        });
        return;
      }
      res.status(500).json({ status: 'ERROR', error: 'Failed to retrieve YouTube Analytics.' });
    }
  });

  // 8b. Single YouTube video metadata lookup (uses authenticated API if connected, else public oEmbed)
  app.get('/api/youtube/video-info', async (req: Request, res: Response) => {
    const raw = typeof req.query['videoId'] === 'string' ? req.query['videoId'] : '';
    const youtubeVideoId = extractYouTubeVideoId(raw);
    if (!youtubeVideoId) {
      res.status(400).json({ error: 'Invalid YouTube video ID or URL.' });
      return;
    }

    let accessToken: string | undefined;
    const sid = resolveSessionIdFromRequest(req);
    const session = getYouTubeSession(sid);
    if (session && sid) {
      accessToken = await ensureFreshAccessToken(sid, session).catch(() => undefined);
    }

    const meta = await fetchSingleYouTubeVideoMetadata(youtubeVideoId, accessToken);
    res.json(meta);
  });

  // 9. Video Upload Foundation (Disk-streamed Multer with MP4/MOV validation + SHA-256 + duration extraction)
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureUploadDir()
        .then(() => cb(null, UPLOAD_TMP_DIR))
        .catch((e) => cb(e as Error, UPLOAD_TMP_DIR));
    },
    filename: (_req, file, cb) => {
      const lower = file.originalname.toLowerCase();
      const ext = lower.endsWith('.mov') ? '.mov' : lower.endsWith('.webm') ? '.webm' : '.mp4';
      cb(null, `${sanitizeId('vidup')}${ext}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter: (_req, file, cb) => {
      const lower = file.originalname.toLowerCase();
      if (!lower.endsWith('.mp4') && !lower.endsWith('.mov') && !lower.endsWith('.webm')) {
        cb(new Error('Only .mp4, .mov, and .webm video files are supported.'));
        return;
      }
      cb(null, true);
    },
  });

  app.post('/api/video/upload', (req: Request, res: Response) => {
    upload.single('video')(req, res, async (multerErr: unknown) => {
      if (multerErr) {
        const msg = multerErr instanceof Error ? multerErr.message : 'File upload failed.';
        res.status(400).json({ status: 'FAILED', error: msg });
        return;
      }

      if (!req.file) {
        res.status(400).json({ status: 'FAILED', error: 'No video file provided in "video" field.' });
        return;
      }

      const validation = validateVideoFileInput({
        fileName: req.file.originalname,
        mimeType: req.file.mimetype,
        sizeBytes: req.file.size,
      });

      if (!validation.valid) {
        await cleanupTempFile(req.file.path);
        res.status(400).json({ status: 'FAILED', error: validation.error });
        return;
      }

      try {
        const uploadId = path.parse(req.file.filename).name;
        const clientDuration = Number(req.body?.['durationSeconds'] || 0);
        const staged = await validateAndInspectStagedFile({
          uploadId,
          filePath: req.file.path,
          fileName: req.file.originalname,
          mimeType: req.file.mimetype,
          sizeBytes: req.file.size,
          clientDurationSeconds: Number.isFinite(clientDuration) ? clientDuration : 0,
        });

        res.status(201).json({
          status: 'UPLOADED',
          uploadId: staged.uploadId,
          fileName: staged.fileName,
          mimeType: staged.mimeType,
          sizeBytes: staged.sizeBytes,
          sha256: staged.sha256,
          durationSeconds: staged.durationSeconds,
          format: staged.format,
          createdAt: staged.createdAt,
        });
      } catch (err) {
        await cleanupTempFile(req.file.path);
        res.status(400).json({
          status: 'FAILED',
          error: err instanceof Error ? err.message : 'Video inspection failed.',
        });
      }
    });
  });

  app.delete('/api/video/upload/:uploadId', async (req: Request, res: Response) => {
    const uploadId = String(req.params['uploadId'] || '');
    const staged = stagedUploads.get(uploadId);
    if (!staged) {
      res.status(404).json({ error: 'Staged upload not found or already cleaned up.' });
      return;
    }
    await cleanupTempFile(staged.filePath);
    stagedUploads.delete(uploadId);
    res.json({ ok: true, uploadId });
  });

  // 10. Modular AI Video Analysis Job Execution
  app.post('/api/video/analyze', async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const title = typeof body?.['title'] === 'string' ? body['title'].trim() : '';
    const videoId = typeof body?.['videoId'] === 'string' ? body['videoId'].trim() : sanitizeId('vid');
    const uploadId = typeof body?.['uploadId'] === 'string' ? body['uploadId'].trim() : undefined;
    const rawYoutubeInput =
      typeof body?.['youtubeVideoId'] === 'string' && body['youtubeVideoId'].trim()
        ? body['youtubeVideoId'].trim()
        : typeof body?.['youtubeUrl'] === 'string'
          ? body['youtubeUrl'].trim()
          : '';
    const youtubeVideoId = rawYoutubeInput ? extractYouTubeVideoId(rawYoutubeInput) : null;

    if (rawYoutubeInput && !youtubeVideoId) {
      res.status(400).json({
        status: 'FAILED',
        error:
          'Invalid YouTube video URL or ID. Provide a valid youtube.com/watch?v=..., youtube.com/shorts/..., youtu.be/..., or 11-character video ID.',
      });
      return;
    }

    const description = typeof body?.['description'] === 'string' ? body['description'].trim() : '';
    const durationSeconds = Number(body?.['durationSeconds'] || 0);
    const format: 'shorts' | 'long' = body?.['format'] === 'shorts' ? 'shorts' : 'long';
    const language =
      body?.['language'] === 'hi' || body?.['language'] === 'hinglish' ? body['language'] : 'en';
    const targetRegion =
      body?.['targetRegion'] === 'IN' || body?.['targetRegion'] === 'US' ? body['targetRegion'] : 'BOTH';
    const transcriptSnippet =
      typeof body?.['transcriptSnippet'] === 'string' ? body['transcriptSnippet'].slice(0, 6000) : '';
    const userApprovedExternalProcessing = body?.['userApprovedExternalProcessing'] === true;
    const sampledFrames = Array.isArray(body?.['sampledFrames'])
      ? (body['sampledFrames'] as Array<{ timestamp: string; mimeType: string; base64Data: string }>)
      : undefined;

    if (!title && !youtubeVideoId && !uploadId) {
      res.status(400).json({
        status: 'FAILED',
        error: 'Video title, YouTube URL, or uploaded file is required for analysis.',
      });
      return;
    }

    let resolvedTitle = title;
    let resolvedDescription = description;
    let resolvedDuration = Number.isFinite(durationSeconds) ? durationSeconds : 0;
    let resolvedFormat: 'shorts' | 'long' = format;

    if (youtubeVideoId && !uploadId && (!resolvedTitle || resolvedDuration <= 0)) {
      let accessToken: string | undefined;
      const sid = resolveSessionIdFromRequest(req);
      const session = getYouTubeSession(sid);
      if (session && sid) {
        accessToken = await ensureFreshAccessToken(sid, session).catch(() => undefined);
      }
      const ytMeta = await fetchSingleYouTubeVideoMetadata(youtubeVideoId, accessToken);
      if (!resolvedTitle && ytMeta.title) resolvedTitle = ytMeta.title;
      if (!resolvedDescription && ytMeta.description) resolvedDescription = ytMeta.description;
      if (resolvedDuration <= 0 && ytMeta.durationSeconds && ytMeta.durationSeconds > 0) {
        resolvedDuration = ytMeta.durationSeconds;
        resolvedFormat = ytMeta.format || (resolvedDuration <= 60 ? 'shorts' : 'long');
      }
    }

    const effectiveTitle = resolvedTitle || (youtubeVideoId ? `YouTube Video (${youtubeVideoId})` : 'Uploaded Video');
    const jobId = sanitizeId('job');
    const job = await runModularVideoAnalysis({
      jobId,
      uploadId,
      videoId,
      ...(youtubeVideoId ? { youtubeVideoId } : {}),
      title: effectiveTitle,
      description: resolvedDescription,
      durationSeconds: resolvedDuration,
      format: resolvedFormat,
      language,
      targetRegion,
      transcriptSnippet,
      sampledFrames,
      userApprovedExternalProcessing,
    });

    const httpStatus = job.status === 'ANALYZED' ? 200 : job.status === 'BLOCKED' ? 403 : 500;
    const overallScore = job.result ? computeEvidenceBasedOverallScore(job.result) : undefined;
    res.status(httpStatus).json({
      ...job,
      resolvedMetadata: {
        title: effectiveTitle,
        description: resolvedDescription,
        durationSeconds: resolvedDuration,
        format: resolvedFormat,
      },
      ...(typeof overallScore === 'number' ? { overallScore } : {}),
    });
  });

  app.get('/api/video/jobs/:jobId', (req: Request, res: Response) => {
    const jobId = String(req.params['jobId'] || '');
    const job = analysisJobs.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'Analysis job not found.' });
      return;
    }
    res.json(job);
  });

  // 11. SEO Studio Endpoint (Gemini-backed, real errors when unconfigured)
  app.post('/api/seo/analyze', async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const topic = typeof body?.['topic'] === 'string' ? body['topic'].trim() : '';
    const existingTitle = typeof body?.['existingTitle'] === 'string' ? body['existingTitle'].trim() : '';
    const format = body?.['format'] === 'shorts' ? 'shorts' : 'long';
    const language =
      body?.['language'] === 'hi' || body?.['language'] === 'hinglish' ? body['language'] : 'en';
    const targetRegion =
      body?.['targetRegion'] === 'IN' || body?.['targetRegion'] === 'US' ? body['targetRegion'] : 'BOTH';

    if (!topic) {
      res.status(400).json({ error: 'Video topic is required.' });
      return;
    }

    try {
      const result = await generateSeoWithGemini({
        topic,
        format,
        language,
        targetRegion,
        existingTitle,
      });
      if (result.blocked) {
        res.status(503).json({ status: 'BLOCKED', error: result.reason });
        return;
      }
      res.json({ status: 'READY', ...result.data });
    } catch (err) {
      res.status(500).json({
        status: 'ERROR',
        error: err instanceof Error ? err.message : 'SEO generation failed.',
      });
    }
  });

  // 12. Reports & History API Endpoints
  app.get('/api/reports', (_req: Request, res: Response) => {
    res.json({ reports: serverReports });
  });

  app.post('/api/reports/generate', (req: Request, res: Response) => {
    const body = req.body as Partial<Report>;
    if (!body.videoId || !body.analysisId || !body.videoTitle) {
      res.status(400).json({ error: 'videoId, analysisId, and videoTitle are required.' });
      return;
    }
    const now = new Date().toISOString();
    const report: Report = {
      id: body.id || sanitizeId('rep'),
      ownerId: body.ownerId || 'server',
      videoId: body.videoId,
      analysisId: body.analysisId,
      videoTitle: body.videoTitle,
      ...(typeof body.overallScore === 'number' ? { overallScore: body.overallScore } : {}),
      strengths: Array.isArray(body.strengths) ? body.strengths.slice(0, 15) : [],
      weaknesses: Array.isArray(body.weaknesses) ? body.weaknesses.slice(0, 15) : [],
      timestampedIssues: Array.isArray(body.timestampedIssues) ? body.timestampedIssues.slice(0, 20) : [],
      priorityImprovements: Array.isArray(body.priorityImprovements)
        ? body.priorityImprovements.slice(0, 15)
        : [],
      ...(body.comparisonSummary ? { comparisonSummary: body.comparisonSummary } : {}),
      dataLimitations: Array.isArray(body.dataLimitations) ? body.dataLimitations.slice(0, 10) : [],
      recommendedNextSteps: Array.isArray(body.recommendedNextSteps)
        ? body.recommendedNextSteps.slice(0, 15)
        : [],
      createdAt: now,
      updatedAt: now,
    };
    serverReports.unshift(report);
    if (serverReports.length > 100) serverReports.pop();
    res.status(201).json({ report });
  });

  app.get('/api/history', (_req: Request, res: Response) => {
    const jobs = Array.from(analysisJobs.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
    res.json({
      jobs,
      stagedUploadsCount: stagedUploads.size,
      reportsCount: serverReports.length,
    });
  });

  return app;
}
