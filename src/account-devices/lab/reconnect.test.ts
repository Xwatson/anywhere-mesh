import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from '../../execution/node_modules/ws/wrapper.mjs';
import { serveControl, control } from '../../execution/control.ts';
import { DeviceClient } from '../client.ts';
import contract from '../contract.cjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(15);
  }
  throw Error('TEST_TIMEOUT');
}

function makeCert(dir) {
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { certPath, keyPath, cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function makeClient(dir, certPath, url, extra = {}) {
  const proj = join(dir, 'proj');
  const stateDir = join(dir, 'state');
  mkdirSync(proj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return new DeviceClient(
    { name: 'Test Device', url, ca: certPath, stateDir, projects: [{ label: 'Proj', path: realpathSync(proj) }] },
    extra,
  );
}

test('contract restricts reconnect method to internal main-process callers', () => {
  assert.doesNotThrow(() => contract.internalValidate('reconnect', {}));
  assert.throws(() => contract.validate('reconnect', {}), /INVALID_FIELDS/);
  assert.throws(() => contract.internalValidate('reconnect', { extra: true }), /INVALID_FIELDS/);
});

test('DeviceClient SSE subscribe emits stream_open/stream_closed on drops & idle timeout, never on explicit closeStream', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-sse-reconnect-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { certPath, cert, key } = makeCert(dir);

  let mode = 'end_after_delta';
  const activeRes = new Set<any>();
  const server = https.createServer({ cert, key }, (req, res) => {
    if (mode === 'http_502') {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('bad gateway');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    activeRes.add(res);
    res.on('close', () => activeRes.delete(res));
    res.write(': open\n\n');
    if (mode === 'end_after_delta') {
      res.write('event: delta\ndata: {"sessionId":"s1","delta":{"kind":"text","text":"hello"}}\n\n');
      setTimeout(() => { if (!res.writableEnded) res.end(); }, 25);
    } else if (mode === 'silent_hang') {
      // Never write anything more so client idle watchdog fires
    } else if (mode === 'keepalive_pings') {
      const iv = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 50);
      res.on('close', () => clearInterval(iv));
    } else if (mode === 'stay_open_delta') {
      res.write('event: delta\ndata: {"sessionId":"s1","delta":{"kind":"text","text":"reconnected"}}\n\n');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    for (const r of activeRes) { try { r.destroy(); } catch {} }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const events: any[] = [];
  const client = makeClient(dir, certPath, `https://127.0.0.1:${(server.address() as any).port}`, {
    onStream: evt => events.push(evt),
    timing: { streamIdleMs: 180 },
  });
  t.after(() => client.disconnect(false));
  client.signed = { token: 'tok', deviceId: randomUUID(), user: { id: 1 }, projects: [] };

  // (a) Clean server EOF after delta -> stream_open, delta, stream_closed
  assert.deepEqual(client.subscribe('s1', 0), { ok: true });
  await until(() => events.some(e => e.type === 'stream_closed' && e.payload?.sessionId === 's1'));
  assert.ok(events.some(e => e.type === 'stream_open' && e.payload?.sessionId === 's1'));
  assert.ok(events.some(e => e.type === 'delta' && e.payload?.delta?.text === 'hello'));
  assert.equal(client.streamReq, null);

  // (b) Non-200 HTTP response -> stream_closed with http_502
  events.length = 0;
  mode = 'http_502';
  client.subscribe('s1', 0);
  const badEvt = await until(() => events.find(e => e.type === 'stream_closed'));
  assert.equal(badEvt.payload.reason, 'http_502');
  assert.equal(client.streamReq, null);

  // (c) Silent hang -> client idle watchdog triggers stream_closed('idle_timeout')
  events.length = 0;
  mode = 'silent_hang';
  client.subscribe('s1', 0);
  const idleEvt = await until(() => events.find(e => e.type === 'stream_closed'), 2000);
  assert.equal(idleEvt.payload.reason, 'idle_timeout');

  // (d) Periodic `: ping\n\n` keeps stream alive past streamIdleMs, and explicit closeStream() emits NO stream_closed
  events.length = 0;
  mode = 'keepalive_pings';
  client.subscribe('s1', 0);
  await until(() => events.some(e => e.type === 'stream_open'));
  await sleep(280);
  assert.equal(events.some(e => e.type === 'stream_closed'), false);
  assert.ok(client.streamReq !== null);
  client.closeStream();
  await sleep(60);
  assert.equal(events.some(e => e.type === 'stream_closed'), false);

  // (e) Re-subscribing after drop immediately receives new events
  events.length = 0;
  mode = 'stay_open_delta';
  client.subscribe('s1', 0);
  await until(() => events.some(e => e.type === 'delta' && e.payload?.delta?.text === 'reconnected'));
});

test('DeviceClient WebSocket auto-reconnect, bidirectional ping, zombie detection via localState, and probeConnections', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-ws-reconnect-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { certPath, cert, key } = makeCert(dir);

  const server = https.createServer({ cert, key }, (_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const deviceSockets: any[] = [];
  let clientPingsReceived = 0;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      if (req.url === '/ws/device') {
        deviceSockets.push(ws);
        ws.on('ping', () => { clientPingsReceived++; });
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    for (const s of deviceSockets) { try { s.terminate(); } catch {} }
    wss.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const client = makeClient(dir, certPath, `https://127.0.0.1:${(server.address() as any).port}`, {
    timing: {
      wsPingIntervalMs: 60,
      deviceWatchdogMs: 2000,
      projectWatchdogMs: 2000,
      watchdogTickMs: 40,
      serverOfflineGraceMs: 60,
      probeTimeoutMs: 80,
      deviceRetryBaseMs: 30,
      projectRetryBaseMs: 30,
      retryMaxMs: 120,
    },
  });
  t.after(() => client.disconnect(false));

  const deviceId = randomUUID();
  const signed = { token: 'tok', deviceId, user: { id: 1 }, projects: [] };
  client.signed = signed;
  client.connect(signed);

  // Wait for first connection and bidirectional client-initiated ping
  await until(() => deviceSockets.length === 1 && client.presence?.readyState === 1);
  await until(() => clientPingsReceived >= 1);

  // Server-side drop -> client auto-reconnects quickly
  deviceSockets[0].terminate();
  await until(() => deviceSockets.length >= 2 && client.presence?.readyState === 1);

  // Half-open zombie detection via localState(): server reports selfDevice offline while client WS claims OPEN
  const countBeforeZombie = deviceSockets.length;
  await sleep(90); // pass presenceOpenedAt > serverOfflineGraceMs
  client.localState({ deviceId, devices: [{ id: deviceId, online: false, disabled: false }], projects: [] });
  await sleep(90); // pass serverOfflineSince > serverOfflineGraceMs
  client.localState({ deviceId, devices: [{ id: deviceId, online: false, disabled: false }], projects: [] });
  await until(() => deviceSockets.length > countBeforeZombie && client.presence?.readyState === 1);

  // probeConnections() keeps healthy socket alive (responds to ping with pong automatically in ws)
  const countBeforeHealthyProbe = deviceSockets.length;
  const probeRes = await client.control('reconnect', {});
  assert.deepEqual(probeRes, { ok: true, probed: true });
  await sleep(140);
  assert.equal(deviceSockets.length, countBeforeHealthyProbe);

  // probeConnections() kills dead/unresponsive socket (simulating post-sleep TCP blackhole where pong never arrives)
  const ws = client.presence;
  const origPing = ws.ping.bind(ws);
  ws.ping = () => {}; // swallow outgoing ping so no pong comes back
  const countBeforeDeadProbe = deviceSockets.length;
  await client.control('reconnect', {});
  await until(() => deviceSockets.length > countBeforeDeadProbe && client.presence?.readyState === 1);
  ws.ping = origPing;
});

test('local broker control socket accepts >64 KiB payloads up to 512 KiB and rejects >512 KiB with FRAME_TOO_LARGE', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-control-size-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, 'control.sock');
  let receivedLen = 0;
  const srv = await serveControl(sockPath, {
    async control(method, params) {
      if (method === 'echoSize') {
        receivedLen = params.content.length;
        return { bytes: receivedLen };
      }
      throw Error('UNEXPECTED');
    },
  });
  t.after(() => new Promise<void>(resolve => srv.close(() => resolve())));

  // 120 KiB payload (larger than old 64 KiB limit, well within 512 KiB) succeeds
  const big = 'x'.repeat(120 * 1024);
  const res = await control(sockPath, 'echoSize', { content: big });
  assert.equal(res.bytes, 120 * 1024);
  assert.equal(receivedLen, 120 * 1024);

  // >512 KiB payload is still rejected cleanly with FRAME_TOO_LARGE
  const huge = 'y'.repeat(530 * 1024);
  await assert.rejects(() => control(sockPath, 'echoSize', { content: huge }), /FRAME_TOO_LARGE/);
});
