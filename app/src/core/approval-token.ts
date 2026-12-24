import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const lifetimeMs = 15 * 60 * 1000;

function getSigningSecret(): string {
  const secret = process.env.MARK_APPROVAL_SECRET || process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error('A 32-byte MARK_APPROVAL_SECRET or JWT_SECRET is required for approvals');
  }
  return secret;
}

export function issueApprovalToken(proposalId: string): { token: string; tokenHash: string; expiresAt: Date } {
  const expiresAt = new Date(Date.now() + lifetimeMs);
  const payload = Buffer.from(JSON.stringify({ proposalId, expiresAt: expiresAt.getTime(), nonce: randomBytes(16).toString('hex') })).toString('base64url');
  const signature = createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  const token = `${payload}.${signature}`;
  return {
    token,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    expiresAt,
  };
}

export function validateApprovalToken(token: unknown, proposalId: string): string | null {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const [payload, suppliedSignature, extra] = token.split('.');
  if (!payload || !suppliedSignature || extra !== undefined) return null;
  try {
    const expectedSignature = createHmac('sha256', getSigningSecret()).update(payload).digest();
    const receivedSignature = Buffer.from(suppliedSignature, 'base64url');
    if (expectedSignature.length !== receivedSignature.length || !timingSafeEqual(expectedSignature, receivedSignature)) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { proposalId?: string; expiresAt?: number };
    if (decoded.proposalId !== proposalId || typeof decoded.expiresAt !== 'number' || decoded.expiresAt <= Date.now()) return null;
    return createHash('sha256').update(token).digest('hex');
  } catch {
    return null;
  }
}
