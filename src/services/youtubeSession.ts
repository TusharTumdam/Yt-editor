import { getFirebaseIdToken } from './firebase.ts';

const SESSION_TOKEN_STORAGE_KEY = 'nova_yt_session_token';

export function getStoredYouTubeSessionToken(): string | null {
  try {
    return window.sessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredYouTubeSessionToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restrictions
  }
}

export function clearStoredYouTubeSessionToken(): void {
  setStoredYouTubeSessionToken(null);
}

export function getYouTubeAuthHeaders(): Record<string, string> {
  const token = getStoredYouTubeSessionToken();
  return token ? { 'X-Nova-Session': token } : {};
}

export async function youtubeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const ytToken = getStoredYouTubeSessionToken();
  if (ytToken && !headers.has('X-Nova-Session')) {
    headers.set('X-Nova-Session', ytToken);
  }
  if (!headers.has('Authorization')) {
    const firebaseToken = await getFirebaseIdToken();
    if (firebaseToken) {
      headers.set('Authorization', `Bearer ${firebaseToken}`);
    }
  }
  const resp = await fetch(input, {
    ...init,
    credentials: 'include',
    headers,
  });
  if (resp.status === 401 && ytToken) {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('/api/youtube/')) {
      clearStoredYouTubeSessionToken();
    }
  }
  return resp;
}
