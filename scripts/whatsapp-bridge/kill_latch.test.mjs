import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createKillLatch } from './kill_latch.js';

test('latch is durable across instances, owner-only, and clears only explicitly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-latch-'));
  const file = path.join(dir, 'state', 'kill.latch');
  try {
    const first = createKillLatch(file, { enabled: true });
    first.latch('test');
    assert.equal(first.isLatched(), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    const restarted = createKillLatch(file, { enabled: true });
    assert.equal(restarted.status().reason, 'test');
    restarted.unlatch();
    assert.equal(first.isLatched(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('disabled latch is inert', () => {
  const latch = createKillLatch('/not-created', { enabled: false });
  assert.equal(latch.latch(), false);
  assert.equal(latch.isLatched(), false);
});
