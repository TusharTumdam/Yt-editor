import crypto from 'node:crypto';
import { getAppUrl } from './config.ts';
import {
  getEncryptionKey,
  type PersistenceStore,
  type YouTubeSessionEntry,
} from './persistence.ts';

const STATE_TTL_MS = 10 * 60 * 1000;

export const STATE_COOKIE_NAME = 'nova_yt_oauth_state';
export const SESSION_COOKIE_NAME = 'nova_yt_session';
export const SESSION_HEADER_NAME = 'x-nova-session';

export type { YouTubeSessionEntry };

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

function getSessionSigningSecret(): Buffer {
  return crypto
    .createHmac('sha256', getEncryptionKey())
    .update('nova-session-signing-v1', 'utf8')
    .digest();
}

export function signSessionToken(sessionId: string): string {
  const sig = crypto
    .createHmac('sha256', getSessionSigningSecret())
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
  try {
    const expectedSig = crypto
      .createHmac('sha256', getSessionSigningSecret())
      .update(sessionId, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const actualBuf = Buffer.from(sig, 'utf8');
    if (expectedBuf.length !== actualBuf.length) return null;
    return crypto.timingSafeEqual(expectedBuf, actualBuf) ? sessionId : null;
  } catch {
    return null;
  }
}

export type OAuthStateFailureReason =
  | 'missing_state'
  | 'missing_cookie'
  | 'missing_binding'
  | 'unknown_or_expired_state'
  | 'nonce_mismatch'
  | 'binding_mismatch'
  | 'owner_mismatch';

export async function createOAuthState(
  store: PersistenceStore,
  ownerUid: string
): Promise<{
  state: string;
  nonce: string;
  bindingToken: string;
  codeVerifier: string;
  codeChallenge: string;
}> {
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const bindingToken = crypto.randomBytes(32).toString('hex');
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());

  await store.saveOAuthState({
    state,
    ownerUid,
    nonceHash: sha256Hex(nonce),
    bindingHash: sha256Hex(bindingToken),
    codeVerifier,
    expiresAt: Date.now() + STATE_TTL_MS,
  });

  return { state, nonce, bindingToken, codeVerifier, codeChallenge };
}

export async function hasValidPendingState(
  store: PersistenceStore,
  incomingState: string | undefined
): Promise<boolean> {
  if (!incomingState) return false;
  return store.hasPendingOAuthState(incomingState);
}

export async function consumeOAuthState(
  store: PersistenceStore,
  incomingState: string | undefined,
  cookieNonce: string | undefined
): Promise<{
  valid: boolean;
  ownerUid?: string;
  codeVerifier?: string;
  reason?: OAuthStateFailureReason;
}> {
  if (!incomingState) {
    return { valid: false, reason: 'missing_state' };
  }
  if (!cookieNonce) {
    return { valid: false, reason: 'missing_cookie' };
  }
  const entry = await store.consumeOAuthState(incomingState);
  if (!entry) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  const matches =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!matches) {
    return { valid: false, reason: 'nonce_mismatch' };
  }
  return { valid: true, ownerUid: entry.ownerUid, codeVerifier: entry.codeVerifier };
}

export async function consumeOAuthStateWithBinding(
  store: PersistenceStore,
  incomingState: string | undefined,
  bindingToken: string | undefined,
  authenticatedUid: string
): Promise<{
  valid: boolean;
  ownerUid?: string;
  codeVerifier?: string;
  reason?: OAuthStateFailureReason;
}> {
  if (!incomingState) {
    return { valid: false, reason: 'missing_state' };
  }
  if (!bindingToken) {
    return { valid: false, reason: 'missing_binding' };
  }
  const entry = await store.consumeOAuthState(incomingState);
  if (!entry) {
    return { valid: false, reason: 'unknown_or_expired_state' };
  }
  if (entry.ownerUid !== authenticatedUid) {
    return { valid: false, reason: 'owner_mismatch' };
  }

  const expectedBuf = Buffer.from(entry.bindingHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(bindingToken), 'utf8');
  const matches =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!matches) {
    return { valid: false, reason: 'binding_mismatch' };
  }
  return { valid: true, ownerUid: entry.ownerUid, codeVerifier: entry.codeVerifier };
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
