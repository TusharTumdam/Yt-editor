import type { NextFunction, Request, Response } from 'express';
import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getServerConfig } from './config.ts';

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
}

export interface AuthVerifier {
  isConfigured: () => boolean;
  verifyIdToken: (idToken: string) => Promise<AuthenticatedUser>;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

let cachedAdminApp: App | null = null;

export function getFirebaseAdminApp(): App | null {
  const cfg = getServerConfig();
  if (!cfg.firebaseProjectId) return null;
  if (cachedAdminApp) return cachedAdminApp;
  const existing = getApps()[0];
  cachedAdminApp = existing ?? initializeApp({ projectId: cfg.firebaseProjectId });
  return cachedAdminApp;
}

export function createFirebaseAuthVerifier(): AuthVerifier {
  return {
    isConfigured: () => {
      if (process.env['BLOCK_FIREBASE_ADMIN'] === '1') return false;
      const cfg = getServerConfig();
      return Boolean(cfg.firebaseProjectId);
    },
    verifyIdToken: async (idToken: string): Promise<AuthenticatedUser> => {
      const app = getFirebaseAdminApp();
      if (!app) {
        throw new Error('FIREBASE_ADMIN_UNCONFIGURED');
      }
      const auth = getAuth(app);
      const decoded: DecodedIdToken = await auth.verifyIdToken(idToken, false);
      return {
        uid: decoded.uid,
        ...(typeof decoded.email === 'string' ? { email: decoded.email } : {}),
        emailVerified: Boolean(decoded.email_verified),
      };
    },
  };
}

export function extractBearerToken(req: Request): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match && match[1] ? match[1].trim() : null;
}

export function createRequireAuthMiddleware(
  verifier: AuthVerifier,
  options: { requireEmailVerified?: boolean } = {}
) {
  const requireEmailVerified = options.requireEmailVerified ?? true;

  return async (req: Request, res: Response, next: NextFunction) => {
    if (!verifier.isConfigured()) {
      res.status(503).json({
        status: 'BLOCKED',
        error: 'Firebase Admin authentication is not configured on this server.',
        missingVars: ['FIREBASE_PROJECT_ID'],
      });
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        status: 'UNAUTHORIZED',
        error: 'Authentication required. Sign in with your verified Google account.',
      });
      return;
    }

    try {
      const user = await verifier.verifyIdToken(token);
      if (requireEmailVerified && !user.emailVerified) {
        res.status(403).json({
          status: 'FORBIDDEN',
          error: 'A verified email address is required to access creator APIs.',
        });
        return;
      }
      req.user = user;
      next();
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'FIREBASE_ADMIN_UNCONFIGURED') {
        res.status(503).json({
          status: 'BLOCKED',
          error: 'Firebase Admin authentication is not configured on this server.',
        });
        return;
      }
      res.status(401).json({
        status: 'UNAUTHORIZED',
        error: 'Invalid or expired authentication token.',
      });
    }
  };
}

export function createOptionalAuthMiddleware(verifier: AuthVerifier) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    if (!verifier.isConfigured()) {
      next();
      return;
    }
    const token = extractBearerToken(req);
    if (!token) {
      next();
      return;
    }
    try {
      const user = await verifier.verifyIdToken(token);
      if (user.emailVerified) {
        req.user = user;
      }
    } catch {
      // Public endpoint continues without authenticated session when token is invalid
    }
    next();
  };
}
