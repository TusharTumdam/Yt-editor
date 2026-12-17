import type { NextFunction, Request, Response } from 'express';

interface RateBucket {
  count: number;
  resetAt: number;
}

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

    if (buckets.size > 5000) {
      for (const [k, b] of buckets.entries()) {
        if (b.resetAt <= now) buckets.delete(k);
      }
    }

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: options.errorMessage || 'Rate limit exceeded. Please wait before retrying.',
        retryAfterSeconds,
      });
      return;
    }

    existing.count += 1;
    next();
  };
}
