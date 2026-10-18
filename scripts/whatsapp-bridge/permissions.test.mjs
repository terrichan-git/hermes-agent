// vault#658 phase 2: owner-only permissions on temp trees only. No real session path is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ensurePrivateDir, hardenTree } from './permissions.js';
import { openArchive } from './archive_store.js';

const mode = p => statSync(p).mode & 0o777;

test('hardenTree makes dirs 0700 and files 0600, recursively, without following symlinks', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wa-perm-'));
  const session = path.join(root, 'session');
  const outside = path.join(root, 'outside.txt');
  try {
    mkdirSync(path.join(session, 'nested'), { recursive: true, mode: 0o755 });
    chmodSync(session, 0o755);
    writeFileSync(path.join(session, 'creds.json'), '{}', { mode: 0o644 });
    writeFileSync(path.join(session, 'nested', 'pre-key-1.json'), '{}', { mode: 0o644 });
    writeFileSync(outside, 'x', { mode: 0o644 });
    symlinkSync(outside, path.join(session, 'link'));
    hardenTree(session);
    assert.equal(mode(session), 0o700);
    assert.equal(mode(path.join(session, 'nested')), 0o700);
    assert.equal(mode(path.join(session, 'creds.json')), 0o600);
    assert.equal(mode(path.join(session, 'nested', 'pre-key-1.json')), 0o600);
    assert.equal(mode(outside), 0o644, 'symlink target outside the tree is untouched');
    hardenTree(path.join(root, 'missing'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ensurePrivateDir creates or tightens to 0700 (mock fs records the calls)', () => {
  const calls = [];
  ensurePrivateDir('/x/y', { mkdirSync: (...a) => calls.push(['mkdir', ...a]), chmodSync: (...a) => calls.push(['chmod', ...a]) });
  assert.deepEqual(calls, [['mkdir', '/x/y', { recursive: true, mode: 0o700 }], ['chmod', '/x/y', 0o700]]);
});

test('archive with hardening: parent dir 0700, db/-wal/-shm 0600; without hardening the parent dir is left alone', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wa-perm-db-'));
  try {
    for (const [name, harden] of [['hard', true], ['soft', false]]) {
      const dir = path.join(root, name);
      mkdirSync(dir, { mode: 0o755 });
      chmodSync(dir, 0o755);
      const dbPath = path.join(dir, 'archive.db');
      const a = openArchive({ path: dbPath, getKey: () => randomBytes(32), hardenPermissions: harden });
      a.recordMessages([{ key: { remoteJid: '120363012345678901@g.us', id: 'M1' }, message: {}, timestamp: 1 }]);
      assert.equal(mode(dir), harden ? 0o700 : 0o755, name);
      for (const s of ['', '-wal', '-shm']) assert.equal(mode(dbPath + s), 0o600, name + s);
      a.close();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
