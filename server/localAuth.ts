import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

export const LOCAL_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOCAL_PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
let dummyPasswordHash: Promise<string> | null = null;

function derivePasswordKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = await derivePasswordKey(password, salt);
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('hex'),
    derivedKey.toString('hex'),
  ].join('$');
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [algorithm, n, r, p, saltHex, keyHex, ...extra] = storedHash.split('$');
  if (
    algorithm !== 'scrypt' ||
    n !== String(SCRYPT_N) ||
    r !== String(SCRYPT_R) ||
    p !== String(SCRYPT_P) ||
    extra.length > 0 ||
    !/^[a-f0-9]{32}$/i.test(saltHex ?? '') ||
    !/^[a-f0-9]{128}$/i.test(keyHex ?? '')
  ) {
    return false;
  }

  const expectedKey = Buffer.from(keyHex, 'hex');
  const actualKey = await derivePasswordKey(password, Buffer.from(saltHex, 'hex'));
  return timingSafeEqual(actualKey, expectedKey);
}

export async function verifyLoginPassword(password: string, storedHash?: string): Promise<boolean> {
  if (storedHash) return verifyPassword(password, storedHash);
  dummyPasswordHash ??= hashPassword('not-a-valid-user-password');
  await verifyPassword(password, await dummyPasswordHash);
  return false;
}

export function createLocalSessionToken(): string {
  return `local.${randomBytes(32).toString('base64url')}`;
}

export function createLocalPasswordResetToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashLocalSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
