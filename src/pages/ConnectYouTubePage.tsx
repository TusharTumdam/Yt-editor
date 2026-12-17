import { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { Cloud, Copy, Check, ExternalLink, LogOut, ShieldAlert, Youtube } from 'lucide-react';
import { BlockedStateCard, StatusIndicator } from '../components/StatusPrimitives.tsx';
import type { YouTubeConnectionState } from '../hooks/useCreatorStore.ts';
import { signInWithGoogleFirebase, signOutFirebase } from '../services/firebase.ts';
import {
  clearStoredYouTubeSessionToken,
  setStoredYouTubeSessionToken,
  youtubeFetch,
} from '../services/youtubeSession.ts';

interface ConnectYouTubePageProps {
  firebaseUser: User | null;
  storageMode: 'firestore' | 'indexeddb';
  ytStatus: YouTubeConnectionState;
  onRefreshStatus: () => Promise<void>;
  onRefreshDb: () => Promise<void>;
}

export function ConnectYouTubePage({
  firebaseUser,
  storageMode,
  ytStatus,
  onRefreshStatus,
  onRefreshDb,
}: ConnectYouTubePageProps) {
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);

  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);
  const oauthSucceededRef = useRef(false);
  const pendingOAuthRef = useRef<{ state: string; bindingToken: string } | null>(null);

  const isInIframe = (() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  })();

  const callbackUrl = `${window.location.origin}/api/youtube/callback`;

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      if (event.data?.type === 'OAUTH_CODE_CALLBACK') {
        stopPolling();
        popupRef.current = null;
        const pending = pendingOAuthRef.current;
        pendingOAuthRef.current = null;

        const code = typeof event.data.code === 'string' ? event.data.code : '';
        const state = typeof event.data.state === 'string' ? event.data.state : '';

        if (!pending || !code || state !== pending.state) {
          oauthSucceededRef.current = false;
          setConnecting(false);
          setError('OAuth state verification failed. Please click Connect My YouTube Channel again.');
          return;
        }

        try {
          const exResp = await fetch('/api/youtube/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              code,
              state,
              bindingToken: pending.bindingToken,
            }),
          });
          const exData = (await exResp.json().catch(() => ({}))) as {
            connected?: boolean;
            sessionToken?: string;
            error?: string;
          };
          if (!exResp.ok || !exData.connected) {
            oauthSucceededRef.current = false;
            setConnecting(false);
            setError(exData.error || 'Failed to complete YouTube OAuth exchange.');
            return;
          }
          if (exData.sessionToken) {
            setStoredYouTubeSessionToken(exData.sessionToken);
          }
          oauthSucceededRef.current = true;
          setConnecting(false);
          setError(null);
          await onRefreshStatus();
        } catch (err) {
          oauthSucceededRef.current = false;
          setConnecting(false);
          setError(err instanceof Error ? err.message : 'Failed to complete YouTube OAuth exchange.');
        }
      } else if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        oauthSucceededRef.current = true;
        pendingOAuthRef.current = null;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(null);
        await onRefreshStatus();
        const checkResp = await youtubeFetch('/api/youtube/status').catch(() => null);
        const checkData = (await checkResp?.json().catch(() => null)) as
          | { connected?: boolean }
          | null;
        if (checkData && !checkData.connected) {
          setError(
            'Google approved access, but your browser blocked session cookies inside the embedded preview. Click "Open App Directly in New Tab" below and connect from there.'
          );
        }
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        oauthSucceededRef.current = false;
        pendingOAuthRef.current = null;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(event.data.error || 'YouTube authorization failed.');
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      stopPolling();
    };
  }, [onRefreshStatus]);

  const handleConnectYouTube = async () => {
    setError(null);
    setConnecting(true);
    oauthSucceededRef.current = false;
    pendingOAuthRef.current = null;
    try {
      const resp = await youtubeFetch('/api/youtube/connect');
      const data = (await resp.json()) as {
        url?: string;
        state?: string;
        bindingToken?: string;
        error?: string;
        status?: string;
      };
      if (!resp.ok || !data.url) {
        setConnecting(false);
        setError(data.error || 'YouTube OAuth is currently blocked due to missing credentials.');
        return;
      }

      if (data.state && data.bindingToken) {
        pendingOAuthRef.current = { state: data.state, bindingToken: data.bindingToken };
      }

      const popup = window.open(data.url, 'nova_youtube_oauth', 'width=600,height=720');
      if (!popup) {
        pendingOAuthRef.current = null;
        setConnecting(false);
        setError('Popup blocked by browser. Allow popups or open the app directly in a new tab.');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollRef.current = window.setInterval(async () => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        await onRefreshStatus();
      }, 500);
    } catch (err) {
      pendingOAuthRef.current = null;
      setConnecting(false);
      setError(err instanceof Error ? err.message : 'Failed to initiate YouTube OAuth.');
    }
  };

  const handleDisconnectYouTube = async () => {
    setDisconnecting(true);
    setError(null);
    try {
      const resp = await youtubeFetch('/api/youtube/disconnect', {
        method: 'POST',
      });
      if (!resp.ok) {
        const body = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'Failed to disconnect YouTube session.');
      }
      clearStoredYouTubeSessionToken();
      await onRefreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleFirebaseSignIn = async () => {
    setAuthLoading(true);
    setError(null);
    try {
      await signInWithGoogleFirebase();
      await onRefreshDb();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Firebase Google sign-in cancelled or failed.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleFirebaseSignOut = async () => {
    setAuthLoading(true);
    try {
      await signOutFirebase();
      await onRefreshDb();
    } finally {
      setAuthLoading(false);
    }
  };

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Firebase Cloud Sync Account */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-purple-500/10 text-purple-400">
              <Cloud className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                1. Cloud Database Account (Firebase Firestore)
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {storageMode === 'firestore'
                  ? 'Signed in with verified Google account — syncing across devices via Firestore.'
                  : 'Currently saving locally in IndexedDB. Sign in with Google to enable Firestore cloud persistence.'}
              </p>
            </div>
          </div>
          <StatusIndicator
            status={storageMode === 'firestore' ? 'READY' : 'FALLBACK_INDEXEDDB'}
            label={storageMode === 'firestore' ? 'Firestore Active' : 'IndexedDB Fallback'}
          />
        </div>

        {firebaseUser ? (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800/80">
            <div className="text-sm text-slate-300">
              Signed in as <span className="font-medium text-white">{firebaseUser.email}</span>
            </div>
            <button
              type="button"
              onClick={handleFirebaseSignOut}
              disabled={authLoading}
              className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-700 hover:bg-slate-800 text-sm font-medium text-slate-200 flex items-center gap-2"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        ) : (
          <div className="pt-2">
            <button
              type="button"
              onClick={handleFirebaseSignIn}
              disabled={authLoading}
              className="min-h-[44px] px-4 py-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-900 text-sm font-medium inline-flex items-center gap-2.5 transition-colors"
            >
              <span>{authLoading ? 'Signing in...' : 'Sign in with Google for Firestore'}</span>
            </button>
          </div>
        )}
      </section>

      {/* YouTube Channel OAuth 2.0 Connection */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-blue-500/10 text-blue-400">
              <Youtube className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-slate-100">
                2. YouTube Data API v3 & Analytics OAuth 2.0
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Server-side OAuth code exchange with PKCE and HttpOnly session cookies. Never asks for your Google password.
              </p>
            </div>
          </div>
          <StatusIndicator status={ytStatus.status} />
        </div>

        {!ytStatus.configured ? (
          <BlockedStateCard
            title="YouTube OAuth Configuration Required"
            reason="YouTube Data API v3 and YouTube Analytics API require server-side OAuth 2.0 Client credentials in AI Studio Settings > Secrets. Public API access cannot read private channel analytics."
            missingItems={ytStatus.missingVars}
          />
        ) : ytStatus.connected ? (
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-medium text-emerald-300">
                YouTube OAuth Session Active
              </div>
              <span className="text-xs text-slate-400 font-mono-tabular">
                Connected {ytStatus.connectedAt ? new Date(ytStatus.connectedAt).toLocaleString() : ''}
              </span>
            </div>
            <div className="text-xs text-slate-300">
              Granted least-privilege scopes: {ytStatus.scopes.join(' · ')}
            </div>
            <div className="pt-1 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={handleDisconnectYouTube}
                disabled={disconnecting}
                className="min-h-[44px] px-4 py-2 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-sm font-medium transition-colors"
              >
                {disconnecting ? 'Revoking token...' : 'Disconnect & Revoke Token'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="text-sm text-slate-300 space-y-1.5">
              <div>Requested least-privilege scopes:</div>
              <div className="font-mono-tabular text-xs text-slate-400">
                youtube.readonly · yt-analytics.readonly
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleConnectYouTube}
                disabled={connecting}
                className="min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium inline-flex items-center gap-2 transition-colors"
              >
                <ExternalLink className="w-4 h-4" aria-hidden="true" />
                <span>{connecting ? 'Waiting for Google OAuth...' : 'Connect My YouTube Channel'}</span>
              </button>

              {(isInIframe || error) && (
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '/'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[44px] px-4 py-2.5 rounded-lg border border-slate-700 bg-[#131C31] hover:border-blue-500/60 text-slate-100 text-sm font-medium inline-flex items-center gap-2 transition-colors"
                >
                  <ExternalLink className="w-4 h-4 text-blue-400" aria-hidden="true" />
                  <span>Open App Directly in New Tab</span>
                </a>
              )}
            </div>
            {isInIframe && (
              <p className="text-xs text-slate-400">
                Running inside an embedded preview. If your browser blocks third-party session cookies during OAuth, open the app directly in a new tab above.
              </p>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-300 flex items-start gap-2.5"
          >
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {/* Callback URL & Setup Guide */}
        <div className="pt-4 border-t border-slate-800/80 space-y-2.5">
          <div className="text-xs font-medium text-slate-300">
            Authorized Redirect URI for Google Cloud Console
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <code className="flex-1 px-3 py-2.5 rounded-lg bg-[#070B14] border border-slate-800 text-xs font-mono-tabular text-blue-300 break-all">
              {callbackUrl}
            </code>
            <button
              type="button"
              onClick={handleCopyCallback}
              className="min-h-[44px] px-3.5 py-2 rounded-lg border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center justify-center gap-1.5 shrink-0"
            >
              {copiedUri ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
              <span>{copiedUri ? 'Copied' : 'Copy URI'}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
