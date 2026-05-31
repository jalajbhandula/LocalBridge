import test from "node:test";
import assert from "node:assert/strict";
import { readWebSocketFrames } from "../../apps/daemon/src/server.ts";

test("WebSocket parser accepts masked 64-bit length browser frames", () => {
  const message = "x".repeat(70_000);
  const payload = Buffer.from(message);
  const mask = Buffer.from([1, 2, 3, 4]);
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) {
    masked[i] ^= mask[i % 4];
  }

  const parsed = readWebSocketFrames(Buffer.concat([header, mask, masked]));

  assert.equal(parsed.messages.length, 1);
  assert.equal(parsed.messages[0], message);
  assert.equal(parsed.remaining.length, 0);
});

test("WebSocket parser exposes fragmented browser frames without treating partial JSON as a message", () => {
  const first = maskedFrame("{\"partial\":", { fin: false, opcode: 1 });
  const second = maskedFrame("\"done\"}", { fin: true, opcode: 0 });

  const parsed = readWebSocketFrames(Buffer.concat([first, second]));

  assert.equal(parsed.messages.length, 0);
  assert.equal(parsed.frames.length, 2);
  assert.equal(parsed.frames[0].fin, false);
  assert.equal(parsed.frames[0].opcode, 1);
  assert.equal(parsed.frames[1].fin, true);
  assert.equal(parsed.frames[1].opcode, 0);
});

function maskedFrame(message: string, options: { fin: boolean; opcode: number }): Buffer {
  const payload = Buffer.from(message);
  const mask = Buffer.from([5, 6, 7, 8]);
  const header = Buffer.from([(options.fin ? 0x80 : 0) | options.opcode, 0x80 | payload.length]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) {
    masked[i] ^= mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}
