import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLocalSessionToken,
  hashLocalSessionToken,
  hashPassword,
  verifyLoginPassword,
  verifyPassword,
} from './localAuth.ts';

test('stores a scrypt password hash and verifies credentials', async () => {
  const password = 'EgyptianStudent2026';
  const storedHash = await hashPassword(password);

  assert.notEqual(storedHash, password);
  assert.match(storedHash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(await verifyPassword(password, storedHash), true);
  assert.equal(await verifyPassword('wrong-password', storedHash), false);
  assert.equal(await verifyPassword(password, 'not-a-valid-hash'), false);
});

test('creates opaque local session tokens and stores only their hash', () => {
  const firstToken = createLocalSessionToken();
  const secondToken = createLocalSessionToken();

  assert.match(firstToken, /^local\.[A-Za-z0-9_-]+$/);
  assert.notEqual(firstToken, secondToken);
  assert.equal(hashLocalSessionToken(firstToken), hashLocalSessionToken(firstToken));
  assert.notEqual(hashLocalSessionToken(firstToken), firstToken);
  assert.notEqual(hashLocalSessionToken(firstToken), hashLocalSessionToken(secondToken));
});

test('does not authenticate a missing email using the dummy password check', async () => {
  assert.equal(await verifyLoginPassword('some-password'), false);
});
