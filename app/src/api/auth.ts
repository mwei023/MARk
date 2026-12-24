import { createHash, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export function requireApiToken(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.MARK_API_TOKEN;
  if (!expected) {
    res.status(503).json({ error: 'API authentication is not configured' });
    return;
  }

  const authorization = req.headers.authorization;
  const match = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/.exec(authorization) : null;
  const supplied = match?.[1] ?? '';
  if (!timingSafeEqual(digest(supplied), digest(expected))) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}
