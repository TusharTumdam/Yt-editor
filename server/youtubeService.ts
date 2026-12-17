import { getServerConfig } from './config.ts';
import { getRedirectUri, type YouTubeSessionEntry } from './oauthHelpers.ts';
import type { PersistenceStore } from './persistence.ts';

export const YOUTUBE_LEAST_PRIVILEGE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export class YouTubeApiError extends Error {
  statusCode: number;
  code: string;
  details?: string;

  constructor(message: string, statusCode: number, code: string, details?: string) {
    super(message);
    this.name = 'YouTubeApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function parseIsoDurationToSeconds(iso: string | undefined): number {
  if (!iso || typeof iso !== 'string') return 0;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!match) return 0;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

async function fetchWithTimeoutAndRetry(
  url: string,
  init: RequestInit,
  retries = 2
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(12000),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        const delayMs = 300 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return response;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        const delayMs = 300 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw new YouTubeApiError(
    'YouTube API request timed out or failed due to network error.',
    504,
    'UPSTREAM_TIMEOUT',
    lastError instanceof Error ? lastError.message : String(lastError)
  );
}

export async function exchangeYouTubeCodeForTokens(params: {
  code: string;
  codeVerifier: string;
}): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
}> {
  const cfg = getServerConfig();
  if (!cfg.youtubeClientId || !cfg.youtubeClientSecret) {
    throw new YouTubeApiError(
      'YouTube OAuth credentials are missing on the server.',
      503,
      'MISSING_CREDENTIALS'
    );
  }

  const resp = await fetchWithTimeoutAndRetry(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: params.code,
      client_id: cfg.youtubeClientId,
      client_secret: cfg.youtubeClientSecret,
      redirect_uri: getRedirectUri('/api/youtube/callback'),
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
    }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    throw new YouTubeApiError(
      data.error_description || data.error || 'Failed to exchange authorization code.',
      resp.status >= 400 ? resp.status : 400,
      'TOKEN_EXCHANGE_FAILED'
    );
  }

  const expiresInMs = (data.expires_in ?? 3600) * 1000;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + expiresInMs,
    scope: data.scope || YOUTUBE_LEAST_PRIVILEGE_SCOPES.join(' '),
  };
}

export async function ensureFreshAccessToken(
  store: PersistenceStore,
  sessionId: string,
  session: YouTubeSessionEntry
): Promise<string> {
  // Refresh if token expires within 60 seconds
  if (session.expiresAt - Date.now() > 60_000) {
    return session.accessToken;
  }

  if (!session.refreshToken) {
    throw new YouTubeApiError(
      'YouTube OAuth access token expired and no refresh token is available. Please reconnect.',
      401,
      'TOKEN_EXPIRED'
    );
  }

  const cfg = getServerConfig();
  if (!cfg.youtubeClientId || !cfg.youtubeClientSecret) {
    throw new YouTubeApiError('Missing YouTube OAuth client credentials.', 503, 'MISSING_CREDENTIALS');
  }

  const resp = await fetchWithTimeoutAndRetry(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.youtubeClientId,
      client_secret: cfg.youtubeClientSecret,
      refresh_token: session.refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    throw new YouTubeApiError(
      data.error_description || data.error || 'Failed to refresh expired YouTube token.',
      401,
      'TOKEN_REFRESH_FAILED'
    );
  }

  const updated: YouTubeSessionEntry = {
    ...session,
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  await store.saveYouTubeSession(sessionId, updated);
  return updated.accessToken;
}

export async function revokeGoogleToken(token: string): Promise<boolean> {
  try {
    const resp = await fetchWithTimeoutAndRetry(
      `${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
      1
    );
    return resp.ok;
  } catch {
    return false;
  }
}

export async function parseYouTubeApiError(resp: Response): Promise<YouTubeApiError> {
  let message = `YouTube API returned HTTP ${resp.status}`;
  let code = 'YOUTUBE_API_ERROR';
  try {
    const body = (await resp.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string }> };
    };
    if (body.error?.message) {
      message = body.error.message;
    }
    const reason = body.error?.errors?.[0]?.reason;
    if (reason) code = reason;
  } catch {
    // Ignore non-JSON body
  }

  if (resp.status === 401) {
    return new YouTubeApiError(
      'YouTube authentication expired or was revoked. Reconnect your channel.',
      401,
      'UNAUTHORIZED',
      message
    );
  }
  if (resp.status === 403) {
    return new YouTubeApiError(
      `YouTube API access forbidden (${code}): ${message}`,
      403,
      code,
      message
    );
  }
  return new YouTubeApiError(message, resp.status, code);
}

export async function fetchAuthenticatedChannel(accessToken: string) {
  const url =
    'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true';
  const resp = await fetchWithTimeoutAndRetry(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    throw await parseYouTubeApiError(resp);
  }

  const data = (await resp.json()) as {
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        description?: string;
        country?: string;
        thumbnails?: { high?: { url?: string }; default?: { url?: string } };
      };
      statistics?: {
        subscriberCount?: string;
        videoCount?: string;
        viewCount?: string;
      };
      contentDetails?: {
        relatedPlaylists?: { uploads?: string };
      };
    }>;
  };

  const item = data.items?.[0];
  if (!item) {
    throw new YouTubeApiError(
      'No YouTube channel found for the authenticated Google account.',
      404,
      'CHANNEL_NOT_FOUND'
    );
  }

  return {
    youtubeChannelId: item.id,
    title: item.snippet?.title || 'Untitled Channel',
    handle: item.snippet?.customUrl || '',
    description: item.snippet?.description || '',
    country: item.snippet?.country || '',
    thumbnailUrl: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.default?.url || '',
    subscriberCount: Number(item.statistics?.subscriberCount || 0),
    videoCount: Number(item.statistics?.videoCount || 0),
    viewCount: Number(item.statistics?.viewCount || 0),
    uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads || '',
  };
}

export async function fetchChannelVideos(
  accessToken: string,
  uploadsPlaylistId: string,
  maxResults = 25
) {
  if (!uploadsPlaylistId) return [];

  const playlistUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
  playlistUrl.searchParams.set('part', 'contentDetails');
  playlistUrl.searchParams.set('playlistId', uploadsPlaylistId);
  playlistUrl.searchParams.set('maxResults', String(Math.min(50, Math.max(1, maxResults))));

  const playlistResp = await fetchWithTimeoutAndRetry(playlistUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!playlistResp.ok) {
    throw await parseYouTubeApiError(playlistResp);
  }

  const playlistData = (await playlistResp.json()) as {
    items?: Array<{ contentDetails?: { videoId?: string } }>;
  };
  const videoIds = (playlistData.items ?? [])
    .map((i) => i.contentDetails?.videoId)
    .filter((id): id is string => Boolean(id));

  if (videoIds.length === 0) return [];

  const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
  videosUrl.searchParams.set('part', 'snippet,contentDetails,statistics');
  videosUrl.searchParams.set('id', videoIds.join(','));

  const videosResp = await fetchWithTimeoutAndRetry(videosUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!videosResp.ok) {
    throw await parseYouTubeApiError(videosResp);
  }

  const videosData = (await videosResp.json()) as {
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        description?: string;
        publishedAt?: string;
        defaultAudioLanguage?: string;
      };
      contentDetails?: { duration?: string };
      statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
    }>;
  };

  return (videosData.items ?? []).map((v) => {
    const durationSeconds = parseIsoDurationToSeconds(v.contentDetails?.duration);
    return {
      youtubeVideoId: v.id,
      title: v.snippet?.title || 'Untitled Video',
      description: v.snippet?.description || '',
      publishedAt: v.snippet?.publishedAt || '',
      durationSeconds,
      format: durationSeconds > 0 && durationSeconds <= 60 ? ('shorts' as const) : ('long' as const),
      viewCount: Number(v.statistics?.viewCount || 0),
      likeCount: Number(v.statistics?.likeCount || 0),
      commentCount: Number(v.statistics?.commentCount || 0),
    };
  });
}

export async function fetchChannelAnalytics(
  accessToken: string,
  startDate: string,
  endDate: string
) {
  const analyticsUrl = new URL('https://youtubeanalytics.googleapis.com/v2/reports');
  analyticsUrl.searchParams.set('ids', 'channel==MINE');
  analyticsUrl.searchParams.set('startDate', startDate);
  analyticsUrl.searchParams.set('endDate', endDate);
  analyticsUrl.searchParams.set(
    'metrics',
    'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments'
  );
  analyticsUrl.searchParams.set('dimensions', 'day');
  analyticsUrl.searchParams.set('sort', 'day');

  const resp = await fetchWithTimeoutAndRetry(analyticsUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    throw await parseYouTubeApiError(resp);
  }

  const data = (await resp.json()) as {
    columnHeaders?: Array<{ name: string }>;
    rows?: Array<Array<string | number>>;
  };

  const trafficUrl = new URL('https://youtubeanalytics.googleapis.com/v2/reports');
  trafficUrl.searchParams.set('ids', 'channel==MINE');
  trafficUrl.searchParams.set('startDate', startDate);
  trafficUrl.searchParams.set('endDate', endDate);
  trafficUrl.searchParams.set('metrics', 'views,estimatedMinutesWatched');
  trafficUrl.searchParams.set('dimensions', 'insightTrafficSourceType');
  trafficUrl.searchParams.set('sort', '-views');

  let trafficSources: Array<{ source: string; views: number; estimatedMinutesWatched: number }> = [];
  let trafficLimitations: string[] = [];

  try {
    const trafficResp = await fetchWithTimeoutAndRetry(trafficUrl.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (trafficResp.ok) {
      const trafficData = (await trafficResp.json()) as {
        rows?: Array<Array<string | number>>;
      };
      trafficSources = (trafficData.rows ?? []).map((r) => ({
        source: String(r[0] || 'UNKNOWN'),
        views: Number(r[1] || 0),
        estimatedMinutesWatched: Number(r[2] || 0),
      }));
    } else {
      trafficLimitations.push(`Traffic source breakdown unavailable (HTTP ${trafficResp.status}).`);
    }
  } catch {
    trafficLimitations.push('Traffic source query timed out or was denied.');
  }

  const dailyRows = (data.rows ?? []).map((r) => ({
    date: String(r[0] || ''),
    views: Number(r[1] || 0),
    estimatedMinutesWatched: Number(r[2] || 0),
    averageViewDurationSeconds: Number(r[3] || 0),
    averageViewPercentage: Number(r[4] || 0),
    likes: Number(r[5] || 0),
    comments: Number(r[6] || 0),
  }));

  return {
    dailyRows,
    trafficSources,
    limitations: [
      'Impressions and CTR require YouTube Reporting API bulk exports or Studio-only metrics not always exposed in YouTube Analytics v2.',
      ...trafficLimitations,
    ],
  };
}

export async function fetchSingleYouTubeVideoMetadata(
  youtubeVideoId: string,
  accessToken?: string
): Promise<{
  youtubeVideoId: string;
  title?: string;
  description?: string;
  channelTitle?: string;
  durationSeconds?: number;
  format?: 'shorts' | 'long';
  publishedAt?: string;
  source: 'youtube_api' | 'oembed' | 'unavailable';
}> {
  if (accessToken) {
    try {
      const apiUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
      apiUrl.searchParams.set('part', 'snippet,contentDetails');
      apiUrl.searchParams.set('id', youtubeVideoId);
      const resp = await fetchWithTimeoutAndRetry(
        apiUrl.toString(),
        { headers: { Authorization: `Bearer ${accessToken}` } },
        1
      );
      if (resp.ok) {
        const data = (await resp.json()) as {
          items?: Array<{
            id: string;
            snippet?: {
              title?: string;
              description?: string;
              channelTitle?: string;
              publishedAt?: string;
            };
            contentDetails?: { duration?: string };
          }>;
        };
        const item = data.items?.[0];
        if (item) {
          const dur = parseIsoDurationToSeconds(item.contentDetails?.duration);
          return {
            youtubeVideoId,
            title: item.snippet?.title,
            description: item.snippet?.description,
            channelTitle: item.snippet?.channelTitle,
            durationSeconds: dur,
            format: dur > 0 && dur <= 60 ? 'shorts' : 'long',
            publishedAt: item.snippet?.publishedAt,
            source: 'youtube_api',
          };
        }
      }
    } catch {
      // Fall back to public oEmbed
    }
  }

  try {
    const oembedUrl = new URL('https://www.youtube.com/oembed');
    oembedUrl.searchParams.set('url', `https://www.youtube.com/watch?v=${youtubeVideoId}`);
    oembedUrl.searchParams.set('format', 'json');
    const resp = await fetch(oembedUrl.toString(), { signal: AbortSignal.timeout(5000) });
    if (resp.ok) {
      const data = (await resp.json()) as { title?: string; author_name?: string };
      return {
        youtubeVideoId,
        title: typeof data.title === 'string' ? data.title : undefined,
        channelTitle: typeof data.author_name === 'string' ? data.author_name : undefined,
        source: 'oembed',
      };
    }
  } catch {
    // Public oEmbed unavailable
  }

  return { youtubeVideoId, source: 'unavailable' };
}

