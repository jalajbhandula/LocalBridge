import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const HASH_PREFIX = "scrypt";
const KEY_LENGTH = 32;

const KDF_PARAMS = {
  N: 32_768,
  r: 8,
  p: 1,
  maxmem: 128 * 32_768 * 8 * 2,
};

export type CreatedAgentToken = {
  plaintext: string;
};

type ScryptParams = { N: number; r: number; p: number; maxmem: number };

export function createAgentToken(): CreatedAgentToken {
  return { plaintext: `lb_${randomBytes(32).toString("base64url")}` };
}

export async function hashToken(token: string): Promise<string> {
  const salt = randomBytes(16).toString("base64url");
  const key = await scrypt(token, salt, KEY_LENGTH, KDF_PARAMS);
  return `${HASH_PREFIX}$N=${KDF_PARAMS.N}$r=${KDF_PARAMS.r}$p=${KDF_PARAMS.p}$${salt}$${key.toString("base64url")}`;
}

export async function verifyAgentToken(token: string, storedHash: string): Promise<boolean> {
  const parsed = parseStoredHash(storedHash);
  if (!parsed) {
    return false;
  }

  const expected = Buffer.from(parsed.encodedKey, "base64url");
  const actual = await scrypt(token, parsed.salt, expected.length, parsed.params);

  if (actual.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(actual, expected);
}

function scrypt(token: string, salt: string, keyLength: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(token, salt, keyLength, params, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function parseStoredHash(
  storedHash: string,
): { params: ScryptParams; salt: string; encodedKey: string } | null {
  const segments = storedHash.split("$");
  if (segments.length < 3 || segments[0] !== HASH_PREFIX) {
    return null;
  }

  const trailing = segments.slice(1);
  const paramSegments = trailing.slice(0, trailing.length - 2);
  const salt = trailing[trailing.length - 2];
  const encodedKey = trailing[trailing.length - 1];
  if (!salt || !encodedKey) {
    return null;
  }

  const params: ScryptParams = paramSegments.length === 0
    ? { N: 16_384, r: 8, p: 1, maxmem: 128 * 16_384 * 8 * 2 }
    : { ...KDF_PARAMS };

  for (const segment of paramSegments) {
    const [key, rawValue] = segment.split("=");
    const value = Number(rawValue);
    if (!Number.isInteger(value) || value <= 0) {
      return null;
    }
    if (key === "N") params.N = value;
    else if (key === "r") params.r = value;
    else if (key === "p") params.p = value;
    else return null;
  }
  params.maxmem = 128 * params.N * params.r * 2;

  return { params, salt, encodedKey };
}
