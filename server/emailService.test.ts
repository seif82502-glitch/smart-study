import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPasswordResetEmailConfigured,
  createPasswordResetUrl,
  isLocalPasswordResetFallbackAllowed,
} from './emailService.ts';

const environmentKeys = [
  'APP_URL',
  'NODE_ENV',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_FROM',
] as const;

function saveEnvironment(): Record<(typeof environmentKeys)[number], string | undefined> {
  return Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]])) as Record<
    (typeof environmentKeys)[number],
    string | undefined
  >;
}

function restoreEnvironment(
  values: Record<(typeof environmentKeys)[number], string | undefined>
): void {
  for (const key of environmentKeys) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('requires SMTP settings and creates an app-owned reset link', () => {
  const previous = saveEnvironment();
  try {
    process.env.APP_URL = 'http://localhost:3000';
    process.env.NODE_ENV = 'development';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'user';
    process.env.SMTP_PASSWORD = 'password';
    process.env.SMTP_FROM = 'Smart Study <reset@example.test>';

    assert.doesNotThrow(assertPasswordResetEmailConfigured);
    const url = new URL(createPasswordResetUrl('opaque-reset-token'));
    assert.equal(url.origin, 'http://localhost:3000');
    assert.equal(url.pathname, '/reset-password');
    assert.equal(url.searchParams.get('token'), 'opaque-reset-token');
  } finally {
    restoreEnvironment(previous);
  }
});

test('rejects insecure app reset URLs in production', () => {
  const previous = saveEnvironment();
  try {
    process.env.APP_URL = 'http://smart-study.example';
    process.env.NODE_ENV = 'production';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'user';
    process.env.SMTP_PASSWORD = 'password';
    process.env.SMTP_FROM = 'Smart Study <reset@example.test>';

    assert.throws(assertPasswordResetEmailConfigured, /HTTPS in production/);
  } finally {
    restoreEnvironment(previous);
  }
});

test('allows reset-link fallback only for loopback development requests', () => {
  const localRequest = {
    nodeEnv: 'development',
    remoteAddress: '127.0.0.1',
    requestHost: 'localhost',
    appUrl: 'http://localhost:3000',
  };

  assert.equal(isLocalPasswordResetFallbackAllowed(localRequest), true);
  assert.equal(
    isLocalPasswordResetFallbackAllowed({ ...localRequest, nodeEnv: 'production' }),
    false
  );
  assert.equal(
    isLocalPasswordResetFallbackAllowed({ ...localRequest, remoteAddress: '192.168.1.20' }),
    false
  );
  assert.equal(
    isLocalPasswordResetFallbackAllowed({ ...localRequest, requestHost: 'smart-study.example' }),
    false
  );
  assert.equal(
    isLocalPasswordResetFallbackAllowed({ ...localRequest, appUrl: 'https://smart-study.example' }),
    false
  );
});
