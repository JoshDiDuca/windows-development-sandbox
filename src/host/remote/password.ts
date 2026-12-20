// Web users' passwords (docs/design/remote-access.md): scrypt from node:crypto, a random salt per user, the cost kept
// with each hash so it can rise later. Async only: the web server never blocks on a hash.
import crypto from 'node:crypto';
import { z } from 'zod';

export const SCRYPT_COST = { n: 32768, r: 8, p: 1, keyLength: 32, saltBytes: 16 } as const;
/** scrypt needs 128 * N * r bytes (32 MiB here); Node's default limit is exactly that, so give it room. */
const MAX_MEMORY = 64 * 1024 * 1024;

const Base64 = (bytes: number): z.ZodString =>
  z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .length(Math.ceil(bytes / 3) * 4);

/** A stored hash: bounded, so a damaged file cannot ask for gigabytes of memory. */
export const PasswordHashSchema = z.strictObject({
  algo: z.literal('scrypt'),
  n: z
    .number()
    .int()
    .min(16384)
    .max(1048576)
    .refine((v) => (v & (v - 1)) === 0, 'a power of two'),
  r: z.number().int().min(1).max(16),
  p: z.number().int().min(1).max(4),
  salt: Base64(SCRYPT_COST.saltBytes),
  hash: Base64(SCRYPT_COST.keyLength),
});
export type PasswordHash = z.output<typeof PasswordHashSchema>;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password.normalize('NFC'),
      salt,
      SCRYPT_COST.keyLength,
      { N: n, r, p, maxmem: MAX_MEMORY },
      (e, key) => (e ? reject(e) : resolve(key)),
    );
  });
}

/** A new hash of this password with a fresh salt. */
export async function hashPassword(
  password: string,
  random: (n: number) => Buffer = crypto.randomBytes,
): Promise<PasswordHash> {
  const { n, r, p, saltBytes } = SCRYPT_COST;
  const salt = random(saltBytes);
  const key = await derive(password, salt, n, r, p);
  return { algo: 'scrypt', n, r, p, salt: salt.toString('base64'), hash: key.toString('base64') };
}

/** The password matches the stored hash (constant time; false for a hash that is not one). */
export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const parsed = PasswordHashSchema.safeParse(stored);
  if (!parsed.success) return false;
  const expected = Buffer.from(parsed.data.hash, 'base64');
  try {
    const key = await derive(
      password,
      Buffer.from(parsed.data.salt, 'base64'),
      parsed.data.n,
      parsed.data.r,
      parsed.data.p,
    );
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch {
    return false; // a parameter Node refuses: nobody gets in with it
  }
}

let dummy: Promise<PasswordHash> | undefined;
/** A hash of a random password, made once: unknown names are checked against it, so they take as long as known ones. */
export function dummyHash(): Promise<PasswordHash> {
  dummy ??= hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummy;
}
