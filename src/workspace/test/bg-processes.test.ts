import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundProcessManager, isPidOrGroupAlive } from '../bg-processes.ts';

test('BackgroundProcessManager handles graceful SIGTERM and escalates to SIGKILL for stubborn process trees with exit proof', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-bg-proof-'));
  const mgr = new BackgroundProcessManager({ stateDir: dir, gracefulStopMs: 250 });
  t.after(async () => {
    await mgr.stopAll();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) Process that responds cleanly to SIGTERM
  const nodeBin = JSON.stringify(process.execPath);
  const graceful = await mgr.start({
    cwd: dir,
    command: `${nodeBin} -e "process.on('SIGTERM', () => { console.log('GRACEFUL_BYE'); process.exit(0); }); console.log('READY_GRACEFUL'); setInterval(() => {}, 1000);"`,
    waitMs: 500,
  });
  assert.equal(graceful.running, true);
  assert.match(graceful.output, /READY_GRACEFUL/);
  const gracefulStopped = await mgr.stop({ processId: graceful.processId });
  assert.equal(gracefulStopped.running, false);
  assert.equal(gracefulStopped.exitConfirmed, true);
  assert.equal(isPidOrGroupAlive(graceful.pid), false);

  // 2) Stubborn process ignoring SIGTERM + spawning a child sleeping in the same process group
  const stubborn = await mgr.start({
    cwd: dir,
    command: `${nodeBin} -e "const { spawn } = require('child_process'); process.on('SIGTERM', () => {}); const c = spawn('sleep', ['60'], { stdio: 'ignore' }); console.log('STUBBORN_CHILD=' + c.pid); setInterval(() => {}, 1000);"`,
    waitMs: 600,
  });
  assert.equal(stubborn.running, true);
  const match = stubborn.output.match(/STUBBORN_CHILD=(\d+)/);
  assert.ok(match, `expected child pid in output: ${stubborn.output}`);
  const childPid = Number(match[1]);
  assert.equal(isPidOrGroupAlive(childPid), true);

  const stopped = await mgr.stop({ processId: stubborn.processId });
  assert.equal(stopped.running, false);
  assert.equal(stopped.exitConfirmed, true);
  assert.equal(isPidOrGroupAlive(stubborn.pid), false);
  assert.equal(isPidOrGroupAlive(childPid), false);
});
