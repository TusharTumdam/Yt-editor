import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_DURATION_SECONDS,
  computeEvidenceBasedOverallScore,
  extractYouTubeVideoId,
  isValidFirestoreId,
  sanitizeId,
  validateVideoFileInput,
} from '../src/lib/validators.ts';
import type { Report } from '../src/types/domain.ts';
import {
  createFirebaseAuthVerifier,
  createOptionalAuthMiddleware,
  createRequireAuthMiddleware,
  type AuthVerifier,
} from './auth.ts';
import { getHealthStatus, getServerConfig } from './config.ts';
import {
  SESSION_COOKIE_NAME,
  SESSION_HEADER_NAME,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  consumeOAuthStateWithBinding,
  createOAuthState,
  getRedirectUri,
  hasValidPendingState,
  isAllowedRequestOrigin,
  renderOAuthCallbackCodeExchangeHtml,
  renderOAuthCallbackHtml,
  signSessionToken,
  verifySessionToken,
} from './oauthHelpers.ts';
import {
  JobConflictError,
  PersistenceBlockedError,
  QuotaExceededError,
  getEncryptionKeyStatus,
  resolveRuntimePersistenceStore,
  type PersistenceStore,
  type YouTubeSessionEntry,
} from './persistence.ts';
import {
  createPersistentRateLimiter,
  createRateLimiter,
  getRateLimitHealth,
} from './rateLimit.ts';
import {
  UPLOAD_TMP_DIR,
  cleanupExpiredUploadsOnDisk,
  cleanupTempFile,
  ensureUploadDir,
  generateSeoWithGemini,
  runModularVideoAnalysis,
  validateAndInspectStagedFile,
  type GeminiExecutorFn,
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

const MAX_DAILY_ANALYSES = Number(process.env['MAX_DAILY_ANALYSES_PER_USER'] || 40);
const MAX_DAILY_SEO = Number(process.env['MAX_DAILY_SEO_PER_USER'] || 60);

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

export interface CreateAppOptions {
  authVerifier?: AuthVerifier;
  store?: PersistenceStore;
  geminiExecutor?: GeminiExecutorFn;
  seoExecutor?: (args: { modelName: string; timeoutMs: number }) => Promise<{ output_text?: string }>;
}

async function resolveOwnedYouTubeSession(
  store: PersistenceStore,
  req: Request,
  ownerUid: string
): Promise<{
  sessionId?: string;
  session?: YouTubeSessionEntry;
  forbidden?: boolean;
}> {
  const candidates: string[] = [];
  const cookieSid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  if (cookieSid && /^[a-f0-9]{64}$/i.test(cookieSid)) {
    candidates.push(cookieSid);
  }
  const headerToken = req.header(SESSION_HEADER_NAME);
  const verifiedSid = verifySessionToken(headerToken);
  if (verifiedSid && !candidates.includes(verifiedSid)) {
    candidates.push(verifiedSid);
  }

  for (const sid of candidates) {
    const entry = await store.getYouTubeSession(sid);
    if (entry) {
      if (entry.ownerUid !== ownerUid) {
        return { forbidden: true };
      }
      return { sessionId: sid, session: entry };
    }
  }
  return {};
}

function handlePersistenceOrDomainError(err: unknown, res: Response): boolean {
  if (err instanceof PersistenceBlockedError) {
    res.status(503).json({ status: 'BLOCKED', error: err.message });
    return true;
  }
  if (err instanceof JobConflictError) {
    res.status(409).json({ status: 'CONFLICT', error: err.message });
    return true;
  }
  if (err instanceof QuotaExceededError) {
    res.status(429).json({ status: 'RATE_LIMITED', error: err.message });
    return true;
  }
  const maybeStatus = (err as { statusCode?: number })?.statusCode;
  if (maybeStatus === 403 || maybeStatus === 404 || maybeStatus === 400) {
    res.status(maybeStatus).json({
      status: 'FAILED',
      error: err instanceof Error ? err.message : 'Request rejected.',
    });
    return true;
  }
  return false;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100mb' }));
  app.use(express.urlencoded({ extended: true, limit: '100mb' }));
  app.use(cookieParser());

  const authVerifier = options.authVerifier ?? createFirebaseAuthVerifier();
  const requireAuth = createRequireAuthMiddleware(authVerifier);
  const optionalAuth = createOptionalAuthMiddleware(authVerifier);

  const getStore = async (): Promise<PersistenceStore> => {
    if (options.store) return options.store;
    return resolveRuntimePersistenceStore();
  };

  const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120 });
  const uploadLimiter = createPersistentRateLimiter(getStore, {
    prefix: 'upload',
    windowMs: 60_000,
    maxRequests: 15,
    errorMessage: 'Too many video uploads. Please wait before uploading again.',
  });
  const aiLimiter = createPersistentRateLimiter(getStore, {
    prefix: 'ai',
    windowMs: 60_000,
    maxRequests: 12,
    errorMessage: 'AI analysis rate limit exceeded. Please wait before running another job.',
  });

  app.use('/api', apiLimiter);

  // 1. Health & configuration status (explicitly public; sanitized; never exposes secrets)
  app.get('/api/health', async (_req: Request, res: Response) => {
    const store = await getStore();
    const persistenceHealth = store.getHealthInfo();
    const encRaw = getEncryptionKeyStatus();
    const encryptionHealth = {
      configured: encRaw.status === 'READY',
      status: encRaw.status,
      ...(encRaw.reason ? { reason: encRaw.reason } : {}),
    };
    const rateLimitingHealth = getRateLimitHealth(persistenceHealth);
    res.json(getHealthStatus(persistenceHealth, encryptionHealth, rateLimitingHealth));
  });

  // 2. YouTube OAuth 2.0 Connect URL (authenticated + bound to req.user.uid)
  app.get('/api/youtube/connect', requireAuth, async (req: Request, res: Response) => {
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

    try {
      const store = await getStore();
      const { state, nonce, bindingToken, codeChallenge } = await createOAuthState(
        store,
        req.user!.uid
      );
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
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to initialize YouTube OAuth flow.' });
    }
  });

  // 3. YouTube OAuth 2.0 Callback (register both with and without trailing slash)
  app.get(['/api/youtube/callback', '/api/youtube/callback/'], async (req: Request, res: Response) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookieNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_OPTIONS);

    try {
      const store = await getStore();

      // Embedded preview fallback: delegate code exchange to exact authenticated opener via bindingToken
      if (!error && code && !cookieNonce && (await hasValidPendingState(store, state))) {
        res.type('html').send(renderOAuthCallbackCodeExchangeHtml(code, state!));
        return;
      }

      const stateCheck = await consumeOAuthState(store, state, cookieNonce);
      if (error || !code || !stateCheck.valid || !stateCheck.codeVerifier || !stateCheck.ownerUid) {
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

      const tokens = await exchangeYouTubeCodeForTokens({
        code,
        codeVerifier: stateCheck.codeVerifier,
      });

      const sessionId = crypto.randomBytes(32).toString('hex');
      await store.saveYouTubeSession(sessionId, {
        ownerUid: stateCheck.ownerUid,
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

  // 3b. Binding-verified server-side code exchange (authenticated + strict CSRF Origin check)
  app.post('/api/youtube/exchange', requireAuth, async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden or missing request origin.' });
      return;
    }

    const body = req.body as { code?: unknown; state?: unknown; bindingToken?: unknown };
    const code = typeof body?.code === 'string' ? body.code : undefined;
    const state = typeof body?.state === 'string' ? body.state : undefined;
    const bindingToken = typeof body?.bindingToken === 'string' ? body.bindingToken : undefined;

    try {
      const store = await getStore();
      const stateCheck = await consumeOAuthStateWithBinding(
        store,
        state,
        bindingToken,
        req.user!.uid
      );
      if (!code || !stateCheck.valid || !stateCheck.codeVerifier || !stateCheck.ownerUid) {
        const statusCode = stateCheck.reason === 'owner_mismatch' ? 403 : 400;
        res.status(statusCode).json({
          error: 'Invalid or expired OAuth binding state. Please click Connect My YouTube Channel again.',
          reason: stateCheck.reason || 'missing_code',
        });
        return;
      }

      const tokens = await exchangeYouTubeCodeForTokens({
        code,
        codeVerifier: stateCheck.codeVerifier,
      });

      const sessionId = crypto.randomBytes(32).toString('hex');
      const connectedAt = new Date().toISOString();
      await store.saveYouTubeSession(sessionId, {
        ownerUid: stateCheck.ownerUid,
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
      if (handlePersistenceOrDomainError(err, res)) return;
      const msg = err instanceof Error ? err.message : 'OAuth token exchange failed';
      console.error('[YouTube OAuth Exchange Error]', msg);
      res.status(500).json({ error: msg });
    }
  });

  // 4. YouTube OAuth session status (never leaks session data to unauthenticated callers or other users)
  app.get('/api/youtube/status', optionalAuth, async (req: Request, res: Response) => {
    const cfg = getServerConfig();
    const configured = Boolean(cfg.youtubeClientId && cfg.youtubeClientSecret);
    const store = await getStore();

    let session: YouTubeSessionEntry | undefined;
    if (req.user) {
      const resolved = await resolveOwnedYouTubeSession(store, req, req.user.uid);
      session = resolved.session;
    }

    res.json({
      configured,
      connected: Boolean(session),
      status: !configured ? 'BLOCKED' : session ? 'CONNECTED' : 'DISCONNECTED',
      scopes: session ? session.scope.split(' ') : [],
      connectedAt: session?.connectedAt ?? null,
      expiresAt: null,
      missingVars: [
        ...(!cfg.youtubeClientId ? ['YOUTUBE_CLIENT_ID'] : []),
        ...(!cfg.youtubeClientSecret ? ['YOUTUBE_CLIENT_SECRET'] : []),
      ],
    });
  });

  // 5. YouTube OAuth disconnect & token revocation (authenticated + strict CSRF Origin + owner check)
  app.post('/api/youtube/disconnect', requireAuth, async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden or missing request origin.' });
      return;
    }

    try {
      const store = await getStore();
      const resolved = await resolveOwnedYouTubeSession(store, req, req.user!.uid);
      if (resolved.forbidden) {
        res.status(403).json({ error: 'Forbidden: cannot disconnect another user session.' });
        return;
      }

      let revoked = false;
      if (resolved.session && resolved.sessionId) {
        revoked = await revokeGoogleToken(
          resolved.session.refreshToken || resolved.session.accessToken
        );
        await store.deleteYouTubeSession(resolved.sessionId);
      }

      res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      res.json({ ok: true, revoked });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to disconnect YouTube session.' });
    }
  });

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

    const store = await getStore();
    const resolved = await resolveOwnedYouTubeSession(store, req, req.user!.uid);
    if (resolved.forbidden) {
      res.status(403).json({
        status: 'FORBIDDEN',
        error: 'YouTube OAuth session belongs to a different user.',
      });
      return null;
    }

    if (!resolved.session || !resolved.sessionId) {
      res.status(401).json({
        status: 'DISCONNECTED',
        error: 'No active YouTube channel session. Connect your YouTube channel via OAuth first.',
      });
      return null;
    }

    try {
      return await ensureFreshAccessToken(store, resolved.sessionId, resolved.session);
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
  app.get('/api/youtube/channel', requireAuth, async (req: Request, res: Response) => {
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
  app.get('/api/youtube/videos', requireAuth, async (req: Request, res: Response) => {
    const accessToken = await resolveYouTubeAccessToken(req, res);
    if (!accessToken) return;

    try {
      const channel = await fetchAuthenticatedChannel(accessToken);
      const parsedMax = Number(req.query['maxResults'] ?? 25);
      const maxResults = Number.isFinite(parsedMax)
        ? Math.min(50, Math.max(1, Math.trunc(parsedMax)))
        : 25;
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
  app.get('/api/youtube/analytics', requireAuth, async (req: Request, res: Response) => {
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

  // 8b. Public YouTube video metadata lookup (uses caller's YouTube API session only when signed in, else public oEmbed)
  app.get('/api/youtube/video-info', optionalAuth, async (req: Request, res: Response) => {
    const raw = typeof req.query['videoId'] === 'string' ? req.query['videoId'] : '';
    const youtubeVideoId = extractYouTubeVideoId(raw);
    if (!youtubeVideoId) {
      res.status(400).json({ error: 'Invalid YouTube video ID or URL.' });
      return;
    }

    let accessToken: string | undefined;
    if (req.user) {
      const store = await getStore();
      const resolved = await resolveOwnedYouTubeSession(store, req, req.user.uid);
      if (resolved.session && resolved.sessionId) {
        accessToken = await ensureFreshAccessToken(store, resolved.sessionId, resolved.session).catch(
          () => undefined
        );
      }
    }

    const meta = await fetchSingleYouTubeVideoMetadata(youtubeVideoId, accessToken);
    res.json(meta);
  });

  // 9. Protected Video Upload Staging (auth runs BEFORE multer touches disk!)
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureUploadDir()
        .then(() => cb(null, UPLOAD_TMP_DIR))
        .catch((e) => cb(e as Error, UPLOAD_TMP_DIR));
    },
    filename: (_req, file, cb) => {
      const lower = (file.originalname || '').toLowerCase();
      const ext = lower.endsWith('.mov') ? '.mov' : lower.endsWith('.webm') ? '.webm' : '.mp4';
      cb(null, `${sanitizeId('vidup')}${ext}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter: (_req, file, cb) => {
      const name = (file.originalname || '').trim();
      const lower = name.toLowerCase();
      if (name.includes('\0') || name.includes('..') || name.includes('/') || name.includes('\\')) {
        cb(new Error('Invalid video file name.'));
        return;
      }
      if (!lower.endsWith('.mp4') && !lower.endsWith('.mov') && !lower.endsWith('.webm')) {
        cb(new Error('Only .mp4, .mov, and .webm video files are supported.'));
        return;
      }
      cb(null, true);
    },
  });

  app.post('/api/video/upload', requireAuth, uploadLimiter, (req: Request, res: Response) => {
    try {
      upload.single('video')(req, res, async (multerErr: unknown) => {
        try {
          if (multerErr) {
            const msg = multerErr instanceof Error ? multerErr.message : 'File upload failed.';
            if (!res.headersSent) {
              res.status(400).json({ status: 'FAILED', error: msg });
            }
            return;
          }

          if (!req.file) {
            if (!res.headersSent) {
              res.status(400).json({ status: 'FAILED', error: 'No video file provided in "video" field.' });
            }
            return;
          }

          const validation = validateVideoFileInput({
            fileName: req.file.originalname,
            mimeType: req.file.mimetype,
            sizeBytes: req.file.size,
          });

          if (!validation.valid) {
            await cleanupTempFile(req.file.path).catch(() => {});
            if (!res.headersSent) {
              res.status(400).json({ status: 'FAILED', error: validation.error });
            }
            return;
          }

          const store = await getStore();
          const uploadId = path.parse(req.file.filename).name;
          const rawDur = Number(req.body?.['durationSeconds'] || 0);
          const clientDuration =
            Number.isFinite(rawDur) && rawDur >= 0 && rawDur <= MAX_VIDEO_DURATION_SECONDS ? rawDur : 0;

          const staged = await validateAndInspectStagedFile({
            store,
            ownerUid: req.user!.uid,
            uploadId,
            filePath: req.file.path,
            fileName: req.file.originalname,
            mimeType: req.file.mimetype,
            sizeBytes: req.file.size,
            clientDurationSeconds: clientDuration,
          });

          if (!res.headersSent) {
            res.status(201).json({
              status: 'UPLOADED',
              uploadId: staged.uploadId,
              fileName: staged.sanitizedFileName,
              mimeType: staged.mimeType,
              sizeBytes: staged.sizeBytes,
              sha256: staged.sha256,
              durationSeconds: staged.durationSeconds,
              format: staged.format,
              createdAt: staged.createdAt,
            });
          }
        } catch (err) {
          if (req.file?.path) {
            await cleanupTempFile(req.file.path).catch(() => {});
          }
          if (!res.headersSent) {
            if (handlePersistenceOrDomainError(err, res)) return;
            res.status(400).json({
              status: 'FAILED',
              error: err instanceof Error ? err.message : 'Video inspection failed.',
            });
          }
        }
      });
    } catch (outerErr) {
      if (!res.headersSent) {
        res.status(500).json({
          status: 'FAILED',
          error: outerErr instanceof Error ? outerErr.message : 'Internal server upload error.',
        });
      }
    }
  });

  // Chunked upload endpoints to prevent connection drops / timeout on large files
  app.post('/api/video/upload/init', requireAuth, uploadLimiter, (req: Request, res: Response) => {
    try {
      const uploadId = sanitizeId('vidup');
      res.status(201).json({ uploadId, chunkSize: 2 * 1024 * 1024 });
    } catch (err) {
      res.status(400).json({ status: 'FAILED', error: err instanceof Error ? err.message : 'Init failed' });
    }
  });

  app.post('/api/video/upload/chunk', requireAuth, uploadLimiter, (req: Request, res: Response) => {
    try {
      upload.single('chunk')(req, res, async (multerErr: unknown) => {
        if (multerErr) {
          const msg = multerErr instanceof Error ? multerErr.message : 'Chunk upload failed.';
          if (!res.headersSent) res.status(400).json({ status: 'FAILED', error: msg });
          return;
        }
        if (!req.file) {
          if (!res.headersSent) res.status(400).json({ status: 'FAILED', error: 'No chunk file provided.' });
          return;
        }
        const uploadId = String(req.body?.uploadId || '');
        const chunkIndex = Number(req.body?.chunkIndex);
        if (!isValidFirestoreId(uploadId) || !Number.isFinite(chunkIndex) || chunkIndex < 0) {
          await cleanupTempFile(req.file.path).catch(() => {});
          if (!res.headersSent) res.status(400).json({ status: 'FAILED', error: 'Invalid uploadId or chunkIndex.' });
          return;
        }
        const targetPath = path.join(UPLOAD_TMP_DIR, `${uploadId}_chunk_${chunkIndex}`);
        await ensureUploadDir();
        await fsp.rename(req.file.path, targetPath);
        if (!res.headersSent) {
          res.json({ ok: true, chunkIndex });
        }
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ status: 'FAILED', error: err instanceof Error ? err.message : 'Chunk error' });
      }
    }
  });

  app.post('/api/video/upload/complete', requireAuth, uploadLimiter, async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        uploadId?: string;
        fileName?: string;
        mimeType?: string;
        sizeBytes?: number;
        durationSeconds?: number;
        totalChunks?: number;
      };
      const uploadId = String(body?.uploadId || '');
      const totalChunks = Number(body?.totalChunks);
      const fileName = String(body?.fileName || 'video.mp4');
      const mimeType = String(body?.mimeType || 'video/mp4');
      const durationSeconds = Number(body?.durationSeconds || 0);

      if (!isValidFirestoreId(uploadId) || !Number.isFinite(totalChunks) || totalChunks <= 0) {
        res.status(400).json({ status: 'FAILED', error: 'Invalid upload completion parameters.' });
        return;
      }

      const lower = fileName.toLowerCase();
      const ext = lower.endsWith('.mov') ? '.mov' : lower.endsWith('.webm') ? '.webm' : '.mp4';
      const finalPath = path.join(UPLOAD_TMP_DIR, `${uploadId}${ext}`);

      await ensureUploadDir();
      const writeStream = fs.createWriteStream(finalPath);
      let totalSize = 0;

      for (let i = 0; i < totalChunks; i++) {
        const chunkPath = path.join(UPLOAD_TMP_DIR, `${uploadId}_chunk_${i}`);
        if (!fs.existsSync(chunkPath)) {
          writeStream.destroy();
          await cleanupTempFile(finalPath).catch(() => {});
          res.status(400).json({ status: 'FAILED', error: `Missing upload chunk index ${i}.` });
          return;
        }
        const buf = await fsp.readFile(chunkPath);
        totalSize += buf.length;
        writeStream.write(buf);
      }
      writeStream.end();

      for (let i = 0; i < totalChunks; i++) {
        const chunkPath = path.join(UPLOAD_TMP_DIR, `${uploadId}_chunk_${i}`);
        await fsp.unlink(chunkPath).catch(() => {});
      }

      const store = await getStore();
      const staged = await validateAndInspectStagedFile({
        store,
        ownerUid: req.user!.uid,
        uploadId,
        filePath: finalPath,
        fileName,
        mimeType,
        sizeBytes: totalSize,
        clientDurationSeconds: durationSeconds,
      });

      res.status(201).json({
        status: 'UPLOADED',
        uploadId: staged.uploadId,
        fileName: staged.sanitizedFileName,
        mimeType: staged.mimeType,
        sizeBytes: staged.sizeBytes,
        sha256: staged.sha256,
        durationSeconds: staged.durationSeconds,
        format: staged.format,
        createdAt: staged.createdAt,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(400).json({
          status: 'FAILED',
          error: err instanceof Error ? err.message : 'Upload completion failed.',
        });
      }
    }
  });

  app.delete('/api/video/upload/:uploadId', requireAuth, async (req: Request, res: Response) => {
    const uploadId = String(req.params['uploadId'] || '');
    if (!isValidFirestoreId(uploadId)) {
      res.status(400).json({ error: 'Invalid uploadId.' });
      return;
    }

    try {
      const store = await getStore();
      await cleanupExpiredUploadsOnDisk(store);
      const staged = await store.getStagedUpload(uploadId);
      if (!staged) {
        res.status(404).json({ error: 'Staged upload not found or already cleaned up.' });
        return;
      }
      if (staged.ownerUid !== req.user!.uid) {
        res.status(403).json({ error: 'Forbidden: you do not own this uploaded file.' });
        return;
      }
      await cleanupTempFile(staged.filePath);
      await store.deleteStagedUpload(uploadId);
      res.json({ ok: true, uploadId });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to remove staged upload.' });
    }
  });

  // 10. Modular AI Video Analysis Job Execution (authenticated, owner-bound, quota & concurrency protected)
  app.post('/api/video/analyze', requireAuth, aiLimiter, async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const title = typeof body?.['title'] === 'string' ? body['title'].trim().slice(0, 200) : '';
    const videoId =
      typeof body?.['videoId'] === 'string' && isValidFirestoreId(body['videoId'].trim())
        ? body['videoId'].trim()
        : sanitizeId('vid');
    const uploadId = typeof body?.['uploadId'] === 'string' ? body['uploadId'].trim() : undefined;
    if (uploadId && !isValidFirestoreId(uploadId)) {
      res.status(400).json({ status: 'FAILED', error: 'Invalid uploadId format.' });
      return;
    }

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

    const description =
      typeof body?.['description'] === 'string' ? body['description'].trim().slice(0, 5000) : '';
    const rawDuration = Number(body?.['durationSeconds'] || 0);
    const durationSeconds =
      Number.isFinite(rawDuration) && rawDuration >= 0 && rawDuration <= MAX_VIDEO_DURATION_SECONDS
        ? rawDuration
        : 0;
    const format: 'shorts' | 'long' = body?.['format'] === 'shorts' ? 'shorts' : 'long';
    const language =
      body?.['language'] === 'hi' || body?.['language'] === 'hinglish' ? body['language'] : 'en';
    const targetRegion =
      body?.['targetRegion'] === 'IN' || body?.['targetRegion'] === 'US' ? body['targetRegion'] : 'BOTH';
    const transcriptSnippet =
      typeof body?.['transcriptSnippet'] === 'string' ? body['transcriptSnippet'].slice(0, 6000) : '';
    const userApprovedExternalProcessing = body?.['userApprovedExternalProcessing'] === true;
    const sampledFrames = Array.isArray(body?.['sampledFrames'])
      ? (body['sampledFrames'] as Array<{ timestamp: string; mimeType: string; base64Data: string }>).slice(
          0,
          8
        )
      : undefined;

    if (!title && !youtubeVideoId && !uploadId) {
      res.status(400).json({
        status: 'FAILED',
        error: 'Video title, YouTube URL, or uploaded file is required for analysis.',
      });
      return;
    }

    try {
      const store = await getStore();
      await cleanupExpiredUploadsOnDisk(store);

      // Verify upload ownership BEFORE quota deduction or metadata lookups
      if (uploadId) {
        const stagedCheck = await store.getStagedUpload(uploadId);
        if (!stagedCheck) {
          res.status(404).json({ status: 'FAILED', error: 'Staged upload not found or expired.' });
          return;
        }
        if (stagedCheck.ownerUid !== req.user!.uid) {
          res.status(403).json({
            status: 'FORBIDDEN',
            error: 'Forbidden: you cannot analyze another user upload.',
          });
          return;
        }
      }

      if (userApprovedExternalProcessing) {
        await store.consumeDailyQuota(req.user!.uid, 'analysis', MAX_DAILY_ANALYSES);
      }

      let resolvedTitle = title;
      let resolvedDescription = description;
      let resolvedDuration = durationSeconds;
      let resolvedFormat: 'shorts' | 'long' = format;

      if (youtubeVideoId && !uploadId && (!resolvedTitle || resolvedDuration <= 0)) {
        let accessToken: string | undefined;
        const resolved = await resolveOwnedYouTubeSession(store, req, req.user!.uid);
        if (resolved.session && resolved.sessionId) {
          accessToken = await ensureFreshAccessToken(
            store,
            resolved.sessionId,
            resolved.session
          ).catch(() => undefined);
        }
        const ytMeta = await fetchSingleYouTubeVideoMetadata(youtubeVideoId, accessToken);
        if (!resolvedTitle && ytMeta.title) resolvedTitle = ytMeta.title;
        if (!resolvedDescription && ytMeta.description) resolvedDescription = ytMeta.description;
        if (resolvedDuration <= 0 && ytMeta.durationSeconds && ytMeta.durationSeconds > 0) {
          resolvedDuration = ytMeta.durationSeconds;
          resolvedFormat = ytMeta.format || (resolvedDuration <= 60 ? 'shorts' : 'long');
        }
      }

      const effectiveTitle =
        resolvedTitle || (youtubeVideoId ? `YouTube Video (${youtubeVideoId})` : 'Uploaded Video');
      const jobId = sanitizeId('job');

      const job = await runModularVideoAnalysis({
        store,
        ownerUid: req.user!.uid,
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
        geminiExecutor: options.geminiExecutor,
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
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({
        status: 'FAILED',
        error: err instanceof Error ? err.message : 'Video analysis failed.',
      });
    }
  });

  app.get('/api/video/jobs/:jobId', requireAuth, async (req: Request, res: Response) => {
    const jobId = String(req.params['jobId'] || '');
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid jobId format.' });
      return;
    }

    try {
      const store = await getStore();
      const job = await store.getAnalysisJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Analysis job not found.' });
        return;
      }
      if (job.ownerUid !== req.user!.uid) {
        res.status(403).json({ error: 'Forbidden: you do not own this analysis job.' });
        return;
      }
      res.json(job);
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to retrieve analysis job.' });
    }
  });

  // 11. SEO Studio Endpoint (authenticated, strict validation, quota-protected)
  app.post('/api/seo/analyze', requireAuth, aiLimiter, async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const topic = typeof body?.['topic'] === 'string' ? body['topic'].trim().slice(0, 300) : '';
    const existingTitle =
      typeof body?.['existingTitle'] === 'string' ? body['existingTitle'].trim().slice(0, 200) : '';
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
      const store = await getStore();
      await store.consumeDailyQuota(req.user!.uid, 'seo', MAX_DAILY_SEO);

      const result = await generateSeoWithGemini({
        topic,
        format,
        language,
        targetRegion,
        existingTitle,
        seoExecutor: options.seoExecutor,
      });
      if (result.blocked) {
        res.status(503).json({ status: 'BLOCKED', error: result.reason });
        return;
      }
      res.json({ status: 'READY', ...result.data });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({
        status: 'ERROR',
        error: err instanceof Error ? err.message : 'SEO generation failed.',
      });
    }
  });

  // 12. Owner-Isolated Reports & History Endpoints
  app.get('/api/reports', requireAuth, async (req: Request, res: Response) => {
    try {
      const store = await getStore();
      const reports = await store.listReportsByOwner(req.user!.uid, 50);
      res.json({ reports });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to list reports.' });
    }
  });

  app.post('/api/reports/generate', requireAuth, async (req: Request, res: Response) => {
    const body = req.body as Partial<Report>;
    if (
      typeof body?.videoId !== 'string' ||
      !isValidFirestoreId(body.videoId) ||
      typeof body?.analysisId !== 'string' ||
      !isValidFirestoreId(body.analysisId) ||
      typeof body?.videoTitle !== 'string' ||
      !body.videoTitle.trim()
    ) {
      res.status(400).json({ error: 'Valid videoId, analysisId, and videoTitle are required.' });
      return;
    }

    const toStringList = (val: unknown, max: number) =>
      Array.isArray(val)
        ? val
            .filter((item): item is string => typeof item === 'string')
            .map((s) => s.slice(0, 1000))
            .slice(0, max)
        : [];

    const now = new Date().toISOString();
    // Always ignore any client-supplied body.ownerId; bind strictly to verified Firebase UID
    const report: Report = {
      id: typeof body.id === 'string' && isValidFirestoreId(body.id) ? body.id : sanitizeId('rep'),
      ownerId: req.user!.uid,
      videoId: body.videoId,
      analysisId: body.analysisId,
      videoTitle: body.videoTitle.trim().slice(0, 200),
      ...(typeof body.overallScore === 'number' &&
      Number.isFinite(body.overallScore) &&
      body.overallScore >= 0 &&
      body.overallScore <= 100
        ? { overallScore: body.overallScore }
        : {}),
      strengths: toStringList(body.strengths, 15),
      weaknesses: toStringList(body.weaknesses, 15),
      timestampedIssues: toStringList(body.timestampedIssues, 20),
      priorityImprovements: toStringList(body.priorityImprovements, 15),
      ...(typeof body.comparisonSummary === 'string'
        ? { comparisonSummary: body.comparisonSummary.slice(0, 2000) }
        : {}),
      dataLimitations: toStringList(body.dataLimitations, 10),
      recommendedNextSteps: toStringList(body.recommendedNextSteps, 15),
      createdAt: now,
      updatedAt: now,
    };

    try {
      const store = await getStore();
      await store.saveReport(report);
      res.status(201).json({ report });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to save report.' });
    }
  });

  app.get('/api/history', requireAuth, async (req: Request, res: Response) => {
    try {
      const store = await getStore();
      const [jobs, stagedUploadsCount, reports] = await Promise.all([
        store.listAnalysisJobsByOwner(req.user!.uid, 50),
        store.countStagedUploadsByOwner(req.user!.uid),
        store.listReportsByOwner(req.user!.uid, 50),
      ]);
      res.json({
        jobs,
        stagedUploadsCount,
        reportsCount: reports.length,
      });
    } catch (err) {
      if (handlePersistenceOrDomainError(err, res)) return;
      res.status(500).json({ error: 'Failed to load user history.' });
    }
  });

  // Safe error fallback so stack traces or internal file paths are never leaked to clients
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error.';
    console.error('[Server Error]', message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  return app;
}
