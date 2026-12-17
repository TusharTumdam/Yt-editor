import fs from 'node:fs';
import path from 'node:path';
import type { SystemHealthStatus } from '../src/types/domain.ts';

export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_FAST_MODEL = 'gemini-3.5-flash-lite';

export interface ServerConfig {
  port: number;
  appUrl: string;
  geminiApiKey: string;
  youtubeClientId: string;
  youtubeClientSecret: string;
  firebaseProjectId?: string;
  sessionEncryptionKey: string;
}

export function getAppUrl(): string {
  const raw = process.env['APP_URL'] || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

export function getServerConfig(): ServerConfig {
  let firebaseProjectId: string | undefined;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string };
      if (parsed.projectId && parsed.projectId !== 'remixed-project-id') {
        firebaseProjectId = parsed.projectId;
      }
    }
  } catch {
    firebaseProjectId = undefined;
  }

  return {
    port: Number(process.env['PORT'] || 3000),
    appUrl: getAppUrl(),
    geminiApiKey: (process.env['GEMINI_API_KEY'] || '').trim(),
    youtubeClientId: (process.env['YOUTUBE_CLIENT_ID'] || '').trim(),
    youtubeClientSecret: (process.env['YOUTUBE_CLIENT_SECRET'] || '').trim(),
    firebaseProjectId,
    sessionEncryptionKey: (process.env['SESSION_ENCRYPTION_KEY'] || '').trim(),
  };
}

export function getHealthStatus(
  persistenceHealth?: NonNullable<SystemHealthStatus['integrations']['persistence']>,
  encryptionHealth?: NonNullable<SystemHealthStatus['integrations']['encryption']>,
  rateLimitingHealth?: NonNullable<SystemHealthStatus['integrations']['rateLimiting']>
): SystemHealthStatus {
  const cfg = getServerConfig();
  const missingGemini: string[] = [];
  if (!cfg.geminiApiKey || cfg.geminiApiKey === 'MY_GEMINI_API_KEY') {
    missingGemini.push('GEMINI_API_KEY');
  }

  const missingYoutube: string[] = [];
  if (!cfg.youtubeClientId) missingYoutube.push('YOUTUBE_CLIENT_ID');
  if (!cfg.youtubeClientSecret) missingYoutube.push('YOUTUBE_CLIENT_SECRET');

  const geminiReady = missingGemini.length === 0;
  const youtubeReady = missingYoutube.length === 0;

  return {
    status: geminiReady ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    server: {
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
    },
    integrations: {
      gemini: {
        configured: geminiReady,
        status: geminiReady ? 'READY' : 'BLOCKED',
        model: GEMINI_MODEL,
        missingVars: missingGemini,
      },
      youtubeOAuth: {
        configured: youtubeReady,
        status: youtubeReady ? 'READY' : 'BLOCKED',
        missingVars: missingYoutube,
        redirectUri: `${cfg.appUrl}/api/youtube/callback`,
      },
      firebase: {
        configured: Boolean(cfg.firebaseProjectId),
        status: cfg.firebaseProjectId ? 'READY' : 'FALLBACK_INDEXEDDB',
        ...(cfg.firebaseProjectId ? { projectId: cfg.firebaseProjectId } : {}),
      },
      ...(persistenceHealth ? { persistence: persistenceHealth } : {}),
      ...(encryptionHealth ? { encryption: encryptionHealth } : {}),
      ...(rateLimitingHealth ? { rateLimiting: rateLimitingHealth } : {}),
    },
  };
}
