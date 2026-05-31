import test from "node:test";
import assert from "node:assert/strict";
import { scrypt as scryptCallback, randomBytes } from "node:crypto";
import { createAgentToken, hashToken, verifyAgentToken } from "../../packages/shared/src/token.ts";

test("hashToken embeds scrypt parameters and uses N=32768", async () => {
  const token = createAgentToken();
  const hash = await hashToken(token.plaintext);
  assert.match(hash, /^scrypt\$N=32768\$r=8\$p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifyAgentToken(token.plaintext, hash), true);
  assert.equal(await verifyAgentToken(token.plaintext + "x", hash), false);
});

test("verifyAgentToken accepts legacy scrypt$<salt>$<key> hashes for backward compatibility", async () => {
  const token = "lb_legacy_token_for_kdf_compat";
  const salt = randomBytes(16).toString("base64url");
  const legacyParams = { N: 16_384, r: 8, p: 1, maxmem: 128 * 16_384 * 8 * 2 };
  const key = await new Promise<Buffer>((resolve, reject) => {
    scryptCallback(token, salt, 32, legacyParams, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
  const legacy = `scrypt$${salt}$${key.toString("base64url")}`;

  assert.equal(await verifyAgentToken(token, legacy), true);
  assert.equal(await verifyAgentToken(token + "x", legacy), false);
});
