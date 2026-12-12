import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  BackpressureWriter,
  NdjsonFramer,
  classifyJsonRpcPrefix,
  leadingJsonProperties,
  type NdjsonOversizedEvent,
} from './ndjson-framer.ts';

test('NdjsonFramer splits fragmented chunks and trims CRLF', () => {
  const lines: string[] = [];
  const oversized: NdjsonOversizedEvent[] = [];
  const framer = new NdjsonFramer({
    maxLineBytes: 1024,
    onLine: (line) => lines.push(line),
    onOversized: (ev) => oversized.push(ev),
  });

  framer.push('{"id":1,"method":"ping"}\r');
  framer.push('\n{"id":2,"re');
  framer.push('sult":{"ok":true}}\n\n{"id":3,"final":true}');
  framer.finish();

  assert.deepEqual(lines, [
    '{"id":1,"method":"ping"}',
    '{"id":2,"result":{"ok":true}}',
    '{"id":3,"final":true}',
  ]);
  assert.equal(oversized.length, 0);
});

test('NdjsonFramer rejects oversized frames without corrupting subsequent lines', () => {
  const lines: string[] = [];
  const oversized: NdjsonOversizedEvent[] = [];
  const framer = new NdjsonFramer({
    maxLineBytes: 512,
    prefixBytes: 256,
    onLine: (line) => lines.push(line),
    onOversized: (ev) => oversized.push(ev),
  });

  const hugeResponse = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    result: { blob: 'x'.repeat(2000) },
  });
  const hugeNotification = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { text: 'y'.repeat(2000) },
  });
  const hugeServerReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 'srv-7',
    method: 'elicitation/create',
    params: { big: 'z'.repeat(2000) },
  });

  // Push in tiny fragments to stress multi-chunk oversized discarding.
  const streamData = `${hugeResponse}\n{"ok":1}\n${hugeNotification}\n${hugeServerReq}\n{"ok":2}\n`;
  for (let i = 0; i < streamData.length; i += 64) {
    framer.push(streamData.slice(i, i + 64));
  }
  framer.finish();

  assert.deepEqual(lines, ['{"ok":1}', '{"ok":2}']);
  assert.equal(oversized.length, 3);
  assert.deepEqual(oversized[0]!.record, { kind: 'response', id: 42 });
  assert.ok(oversized[0]!.observedBytes > 2000);
  assert.deepEqual(oversized[1]!.record, { kind: 'notification', method: 'session/update' });
  assert.deepEqual(oversized[2]!.record, { kind: 'server-request', id: 'srv-7', method: 'elicitation/create' });
});

test('classifyJsonRpcPrefix does not confuse nested keys with envelope keys', () => {
  assert.deepEqual(
    classifyJsonRpcPrefix('{"jsonrpc":"2.0","result":{"id":99,"method":"fake"},"id":7}'),
    { kind: 'response', id: 7 },
  );
  assert.deepEqual(
    classifyJsonRpcPrefix('{"jsonrpc":"2.0","id":12'),
    { kind: 'response-unknown' },
  );
  assert.equal(leadingJsonProperties('not json').length, 0);
  assert.deepEqual(classifyJsonRpcPrefix('plain stdout log'), { kind: 'unknown' });
});

test('BackpressureWriter pauses readable when sink backpressures and resumes on drain', async () => {
  const source = new PassThrough();
  const sink = new PassThrough({ highWaterMark: 16 });
  let broken = false;
  const writer = new BackpressureWriter(source, sink, () => { broken = true; });

  const ok = writer.write(Buffer.alloc(64, 0x61));
  assert.equal(ok, false);
  assert.equal(source.isPaused(), true);

  // Consume sink so drain fires.
  const chunks: Buffer[] = [];
  sink.on('data', (c) => chunks.push(c));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(Buffer.concat(chunks).length, 64);
  assert.equal(source.isPaused(), false);
  assert.equal(broken, false);

  sink.destroy();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(broken, true);
  writer.detach();
});
