import { randomBytes } from 'node:crypto';

export function generateInvitationId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString('hex');
  return `inv_${ts}_${rand}`;
}

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

export function generateDeliveryLogId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString('hex');
  return `log_${ts}_${rand}`;
}

export function generateMessageId(prefix = 'msg'): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

export function generateBulkJobId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString('hex');
  return `blk_${ts}_${rand}`;
}
