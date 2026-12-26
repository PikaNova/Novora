import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getRateLimitKey,
  isWriteTierExemptAction,
  rateLimitDecision,
  readRateLimitSetting,
} from '../api/_rateLimiter.js';

test('shared rate limit decision enforces a fixed window and reports the retry delay', () => {
  const options = { windowMs: 10_000, maxRequests: 2 };
  assert.deepEqual(rateLimitDecision(1, 100, 850, options), { allowed: true, retryAfterMs: 0 });
  assert.deepEqual(rateLimitDecision(3, 100, 850, options), { allowed: false, retryAfterMs: 9_250 });
  assert.deepEqual(rateLimitDecision(1, 10_100, 10_100, options), { allowed: true, retryAfterMs: 0 });
});

test('entry limit settings accept only positive finite values', () => {
  assert.equal(readRateLimitSetting('12.9', 10), 12);
  assert.equal(readRateLimitSetting('0', 10), 10);
  assert.equal(readRateLimitSetting('-2', 10), 10);
  assert.equal(readRateLimitSetting('Infinity', 10), 10);
  assert.equal(readRateLimitSetting(undefined, 10), 10);
});

test('entry limiter hashes bearer tokens before using them as keys', () => {
  const key = getRateLimitKey({
    headers: { authorization: 'Bearer sensitive-token' },
    method: 'POST',
    body: { instanceId: 'device-a' },
  });
  assert.match(key, /^token:[a-f0-9]{64}$/);
  assert.doesNotMatch(key, /sensitive-token/);
});

test('entry limiter keys unauthenticated requests by IP instead of caller-controlled device id', () => {
  assert.equal(
    getRateLimitKey({
      headers: {},
      method: 'POST',
      body: { instanceId: 'device-a' },
    }),
    'ip:unknown',
  );
  assert.equal(
    getRateLimitKey({
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
      method: 'GET',
    }),
    'ip:1.2.3.4',
  );
});

test('only polling and heartbeat requests bypass the entry write tier', () => {
  assert.equal(isWriteTierExemptAction('device-heartbeat'), true);
  assert.equal(isWriteTierExemptAction('plugin-pair-status'), true);
  assert.equal(isWriteTierExemptAction('plugin-bootstrap'), true);
  assert.equal(isWriteTierExemptAction('plugin-viewer-heartbeat'), true);
  assert.equal(isWriteTierExemptAction('plugin-pair-start'), false);
  assert.equal(isWriteTierExemptAction('plugin-pair-confirm'), false);
  assert.equal(isWriteTierExemptAction('device-binding'), false);
});
