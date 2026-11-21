import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';

const BCRYPT_ROUNDS = parseInt(process.env.BCRYPT_ROUNDS || '12', 10);

/**
 * Hash a password using bcrypt.
 * Never store plain-text passwords.
 */
export async function hashPassword(plainText: string): Promise<string> {
  return bcrypt.hash(plainText, BCRYPT_ROUNDS);
}

/**
 * Compare a plain-text password against a bcrypt hash.
 */
export async function comparePassword(plainText: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plainText, hash);
}

/**
 * A real hash with the same cost as stored passwords. Login compares against it
 * when the email is unknown, so both cases take the same time and response time
 * does not reveal which emails have accounts. (A malformed hash returns at once.)
 */
let dummyHash: Promise<string> | null = null;
export function getDummyPasswordHash(): Promise<string> {
  dummyHash ??= bcrypt.hash(randomBytes(16).toString('hex'), BCRYPT_ROUNDS);
  return dummyHash;
}

/**
 * Generate a cryptographically random token.
 */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Hash a token (for safe storage — never store raw tokens in DB).
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Generate a short-lived playback token ID.
 */
export function generatePlaybackTokenId(): string {
  return `ptk_${randomBytes(24).toString('hex')}`;
}
