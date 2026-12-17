import type { NextFunction, Request, Response } from 'express';
import type { SystemHealthStatus } from '../src/types/domain.ts';
import {
  PersistenceBlockedError,
  type PersistenceHealthInfo,
  type PersistenceStore,
} from './persistence.ts';

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Explicitly process-local in-memory rate limiter for fast IP/UID burst protection.
 * Does NOT provide cross-instance distributed guarantees and labels responses with
 * `X-RateLimit-Scope: process-local`.
 */
export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyGenerator?: (req: Request) => string;
  errorMessage?: string;
}) {
  const buckets = new Map<string, RateBucket>();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const defaultKey = req.user?.uid ? `uid:${req.user.uid}` : `ip:${req.ip || 'unknown'}`;
    const key = options.keyGenerator ? options.keyGenerator(req) : defaultKey;
    const existing = buckets.get(key);

    res.setHeader('X-RateLimit-Scope', 'process-local');

    if (buckets.size > 5000) {
      for (const [k, b] of buckets.entries()) {
        if (b.resetAt <= now) buckets.delete(k);
      }
    }

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - 1)));
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.status(429).json({
        error: options.errorMessage || 'Rate limit exceeded. Please wait before retrying.',
        retryAfterSeconds,
        scope: 'process-local',
      });
      return;
    }

    existing.count += 1;
    res.setHeader(
      'X-RateLimit-Remaining',
      String(Math.max(0, options.maxRequests - existing.count))
    );
    next();
  };
}

/**
 * Shared persistent UID-keyed rate limiter backed by PersistenceStore (`FirestoreAdminPersistenceStore`
 * atomic transactions in production; fails closed with HTTP 503 BLOCKED when store is blocked).
 */
export function createPersistentRateLimiter(
  getStore: () => Promise<PersistenceStore>,
  options: {
    windowMs: number;
    maxRequests: number;
    prefix: string;
    errorMessage?: string;
  }
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const identity = req.user?.uid ? `uid:${req.user.uid}` : `ip:${req.ip || 'unknown'}`;
    const bucketKey = `${options.prefix}:${identity}`;

    try {
      const store = await getStore();
      const check = await store.consumeRateLimit(bucketKey, options.windowMs, options.maxRequests);
      res.setHeader('X-RateLimit-Scope', check.distributed ? 'distributed' : 'local-instance');
      res.setHeader('X-RateLimit-Remaining', String(check.remaining));

      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSeconds));
        res.status(429).json({
          error: options.errorMessage || 'Rate limit exceeded. Please wait before retrying.',
          retryAfterSeconds: check.retryAfterSeconds,
          distributed: check.distributed,
        });
        return;
      }
      next();
    } catch (err) {
      if (err instanceof PersistenceBlockedError) {
        res.status(503).json({ status: 'BLOCKED', error: err.message });
        return;
      }
      next(err);
    }
  };
}

export function getRateLimitHealth(
  persistenceHealth?: PersistenceHealthInfo
): NonNullable<SystemHealthStatus['integrations']['rateLimiting']> {
  if (persistenceHealth?.backend === 'firestore-admin' && persistenceHealth.distributedReady) {
    return {
      mode: 'firestore-distributed',
      distributedReady: true,
      status: 'READY',
    };
  }
  if (persistenceHealth?.backend === 'blocked') {
    return {
      mode: 'blocked',
      distributedReady: false,
      status: 'BLOCKED',
      reason:
        persistenceHealth.reason ||
        'Distributed rate limiting is BLOCKED because production persistence is unavailable.',
    };
  }
  return {
    mode: 'process-local-memory',
    distributedReady: false,
    status: 'BLOCKED',
    reason:
      'Shared multi-instance distributed rate limiting is BLOCKED (single-instance local limits active); Firestore Admin persistence is required for distributed rate limits.',
  };
}
