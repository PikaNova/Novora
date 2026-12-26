import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const DEVICE_PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

export function createDeviceCredential(): string {
  return `dv1.${randomBytes(32).toString('base64url')}`;
}

export function createDevicePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashDeviceSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url');
}

export function matchesDeviceSecret(secret: string, expectedHash: string): boolean {
  if (!secret || !expectedHash) return false;
  const actual = Buffer.from(hashDeviceSecret(secret));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function readDeviceCredential(authorization: string | string[] | undefined): string {
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = String(value ?? '').match(/^Bearer\s+(dv1\.[A-Za-z0-9_-]{40,80})$/);
  return match?.[1] ?? '';
}
