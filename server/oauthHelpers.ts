import crypto from 'node:crypto';
import { getAppUrl } from './config.ts';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 2000;

export interface PendingOAuthState {
  nonceHash: string;
  bindingHash: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface YouTubeSessionEntry {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
  connectedAt: string;
}

const globalStore = globalThis as typeof globalThis & {
  __novaOAuthStates?: Map<string, PendingOAuthState>;
  __novaOAuthSessions?: Map<string, YouTubeSessionEntry>;
  __novaSessionHmacSecret?: Buffer;
};

const pendingStates = (globalStore.__novaOAuthStates ??= new Map<string, PendingOAuthState>());
const sessions = (globalStore.__novaOAuthSessions ??= new Map<string, YouTubeSessionEntry>());
const sessionHmacSecret = (globalStore.__novaSessionHmacSecret ??= crypto.randomBytes(32));

export const STATE_COOKIE_NAME = 'nova_yt_oauth_state';
export const SESSION_COOKIE_NAME = 'nova_yt_session';
export const SESSION_HEADER_NAME = 'x-nova-session';

export function getExpectedOrigin(): string {
  return new URL(getAppUrl()).origin;
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  try {
    return new URL(originHeader).origin === getExpectedOrigin();
  } catch {
    return false;
  }
}

export function getRedirectUri(callbackPath = '/api/youtube/callback'): string {
  return `${getAppUrl()}${callbackPath}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function signSessionToken(sessionId: string): string {
  const sig = crypto
    .createHmac('sha256', sessionHmacSecret)
    .update(sessionId, 'utf8')
    .digest('hex');
  return `${sessionId}.${sig}`;
}

export function verifySessionToken(token: string | undefined): string | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const sessionId = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^[a-f0-9]{64}$/i.test(sessionId) || !/^[a-f0-9]{64}$/i.test(sig)) {
    return null;
  }
  const expectedSig = crypto
    .createHmac('sha256', sessionHmacSecret)
    .update(sessionId, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const actualBuf = Buffer.from(sig, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return null;
  return crypto.timingSafeEqual(expectedBuf, actualBuf) ? sessionId : null;
}

export function createOAuthState(): {
  state: string;
  nonce: string;
  bindingToken: string;
  codeVerifier: string;
  codeChallenge: string;
} {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }

  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const bindingToken = crypto.randomBytes(32).toString('hex');
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());

  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    bindingHash: sha256Hex(bindingToken),
    codeVerifier,
    expiresAt: now + STATE_TTL_MS,
  });

  return { state, nonce, bindingToken, codeVerifier, codeChallenge };
}

export type OAuthStateFailureReason =
  | 'missing_state'
  | 'missing_cookie'
  | 'missing_binding'
  | 'unknown_or_expired_state'
  | 'nonce_mismatch'
  | 'binding_mismatch';

export function hasValidPendingState(incomingState: string | undefined): boolean {
  if (!incomingState) return false;
  const entry = pendingStates.get(incomingState);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    pendingStates.delete(incomingState);
    return false;
  }
  return true;
}

export function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined
): { valid: boolean; codeVerifier?: string; reason?: OAuthStateFailureReason } {
  if (!incomingState) {
    return { valid: false, reason: 'missing_state' };
  }
  if (!cookieNonce) {
    return { valid: false, reason: 'missing_cookie' };
  }
  const entry = pendingStates.get(incomingState);
  if (!entry) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  const matches =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!matches) {
    return { valid: false, reason: 'nonce_mismatch' };
  }
  return { valid: true, codeVerifier: entry.codeVerifier };
}

export function consumeOAuthStateWithBinding(
  incomingState: string | undefined,
  bindingToken: string | undefined
): { valid: boolean; codeVerifier?: string; reason?: OAuthStateFailureReason } {
  if (!incomingState) {
    return { valid: false, reason: 'missing_state' };
  }
  if (!bindingToken) {
    return { valid: false, reason: 'missing_binding' };
  }
  const entry = pendingStates.get(incomingState);
  if (!entry) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }

  const expectedBuf = Buffer.from(entry.bindingHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(bindingToken), 'utf8');
  const matches =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!matches) {
    return { valid: false, reason: 'binding_mismatch' };
  }
  return { valid: true, codeVerifier: entry.codeVerifier };
}

export function saveYouTubeSession(sessionId: string, entry: YouTubeSessionEntry): void {
  const now = Date.now();
  for (const [key, item] of sessions.entries()) {
    if (item.expiresAt <= now && !item.refreshToken) {
      sessions.delete(key);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
  sessions.set(sessionId, entry);
}

export function getYouTubeSession(sessionId: string | undefined): YouTubeSessionEntry | null {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now() && !entry.refreshToken) {
    sessions.delete(sessionId);
    return null;
  }
  return entry;
}

export function deleteYouTubeSession(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(sessionId);
}

export function renderOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'YouTube authorization failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'YouTube channel connected. This window will close automatically.'
    : 'YouTube connection failed. You can close this window and review the error details.';

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>NOVA YOUTUBE AI — OAuth Callback</title></head>
  <body style="background:#070B14;color:#e2e8f0;font-family:system-ui,sans-serif;padding:24px;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}

export function renderOAuthCallbackCodeExchangeHtml(code: string, state: string): string {
  const safeJson = JSON.stringify({
    type: 'OAUTH_CODE_CALLBACK',
    code,
    state,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>NOVA YOUTUBE AI — Completing Connection</title></head>
  <body style="background:#070B14;color:#e2e8f0;font-family:system-ui,sans-serif;padding:24px;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        }
      })();
    </script>
    <p>Completing YouTube connection. If this window stays open, close it and use "Open App Directly in New Tab".</p>
  </body>
</html>`;
}
