import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createKeychain } from './keychain.js';

test('Linux/mock file keychain round-trips secrets with owner-only permissions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-keychain-'));
  const file = path.join(dir, 'private', 'secrets.json');
  try {
    const keychain = createKeychain({ backend: 'mock', filePath: file });
    assert.equal(keychain.getSecret('missing'), null);
    keychain.setSecret('BRIDGE_ARCHIVE_KEY', 'secret-value');
    assert.equal(keychain.getSecret('BRIDGE_ARCHIVE_KEY'), 'secret-value');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('macOS provider is exercised through an injected exec: no real keychain call on the box', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args]); if (args.includes('svc:MISSING')) throw new Error('not found'); return 'ab12\n'; };
  const keychain = createKeychain({ backend: 'macos', exec });
  assert.equal(keychain.backend, 'macos');
  assert.equal(keychain.getSecret('BRIDGE_ARCHIVE_KEY'), 'ab12');
  assert.equal(calls[0][0], '/usr/bin/security');
  assert.deepEqual(calls[0].slice(1, 4), ['find-generic-password', '-s', 'hermes-whatsapp-bridge:BRIDGE_ARCHIVE_KEY']);
  const other = createKeychain({ backend: 'macos', exec: (c, a) => { calls.push(a); throw new Error('item not found'); } });
  assert.equal(other.getSecret('MISSING'), null, 'lookup failure is null, never a throw with details');
  assert.throws(() => keychain.setSecret('BRIDGE_ARCHIVE_KEY', 'secret-value'), (err) => {
    assert.doesNotMatch(err.message, /secret-value/);
    return /refusing to pass a secret on the command line/.test(err.message);
  });
  assert.equal(calls.length, 2, 'setSecret never shells out');
});

test('unknown backend is refused and the file backend needs a path', () => {
  assert.throws(() => createKeychain({ backend: 'vault' }), /unsupported keychain backend/);
  assert.throws(() => createKeychain({ backend: 'mock' }), /path is required/);
});
