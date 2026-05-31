import test from "node:test";
import assert from "node:assert/strict";
import { readWebSocketFrames } from "../../apps/daemon/src/server.ts";

test("readWebSocketFrames rejects unmasked client data frames", () => {
  const payload = Buffer.from("{}", "utf8");
  const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  assert.throws(() => readWebSocketFrames(frame), /must be masked/);
});

test("readWebSocketFrames rejects oversize frames", () => {
  const length = 2 * 1024 * 1024;
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  assert.throws(() => readWebSocketFrames(header), /too large/);
});

test("readWebSocketFrames rejects control frames using extended length", () => {
  const header = Buffer.from([0x88, 0x80 | 126, 0x00, 0x10]);
  assert.throws(() => readWebSocketFrames(header), /control frame/);
});
