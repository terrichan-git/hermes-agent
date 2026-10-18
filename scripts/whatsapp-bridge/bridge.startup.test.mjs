// vault#658 regression: evaluate bridge.js top-level setup (everything before "// Start")
// in a child process with a temp HOME and session, so a use-before-declaration
// (TDZ) error fails the suite. No socket is opened and no HTTP port is bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function evalSetup(extraEnv = {}, { epilogue = '', prepare = () => {}, inspect = () => {} } = {}) {
  const src = readFileSync(path.join(here, 'bridge.js'), 'utf8');
  const cut = src.indexOf('\n// Start\n');
  assert.ok(cut > 0, 'bridge.js must keep its "// Start" marker');
  const probe = path.join(here, `.startup-probe-${process.pid}-${Date.now()}.mjs`);
  const home = mkdtempSync(path.join(tmpdir(), 'hermes-wa-startup-'));
  writeFileSync(probe, src.slice(0, cut) + `\n${epilogue}\nconsole.log('STARTUP_OK');\nprocess.exit(0);\n`);
  try {
    const env = typeof extraEnv === 'function' ? extraEnv(home) : extraEnv;
    prepare(home);
    const r = spawnSync(process.execPath, [probe, '--port', '0', '--session', path.join(home, 'wa', 'session')], {
      env: { PATH: process.env.PATH, HOME: home, ...env },
      encoding: 'utf8',
      timeout: 20000,
    });
    inspect(home, r);
    return r;
  } finally {
    rmSync(probe, { force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

test('bridge.js top-level setup evaluates with all flags off', () => {
  const r = evalSetup();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /STARTUP_OK/);
});

test('bridge.js top-level setup evaluates with archive on and a valid key', () => {
  const r = evalSetup({ BRIDGE_ARCHIVE_ENABLED: '1', BRIDGE_ARCHIVE_KEY_HEX: 'a'.repeat(64) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /STARTUP_OK/);
});

// --- vault#658 phase 2 ---
import { mkdirSync, statSync, existsSync, readdirSync } from 'node:fs';

const KEY = 'a'.repeat(64);
const TOKENS = { BRIDGE_TOKEN_READ: 'r'.repeat(40), BRIDGE_TOKEN_SEND: 's'.repeat(40), BRIDGE_TOKEN_OPERATOR: 'o'.repeat(40) };
const STATE = "console.log('STATE ' + JSON.stringify({ archive: !!archive, history: !!historySync, latched: killLatch.isLatched(), latchEnabled: killLatch.enabled }));";
const state = (r) => {
  const line = r.stdout.split('\n').find(l => l.includes('STATE {'));
  assert.ok(line, r.stdout + r.stderr);
  return JSON.parse(line.slice(line.indexOf('STATE {') + 6));
};

test('no flags: phase-2 features are all inert and nothing is created on disk', () => {
  const r = evalSetup({}, { epilogue: STATE, inspect: (home) => {
    // Base 4097709b0c already creates the session dir; phase 2 must add nothing beside it.
    assert.deepEqual(readdirSync(path.join(home, 'wa')), ['session']);
  } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(state(r), { archive: false, history: false, latched: false, latchEnabled: false });
});

test('a latch file is ignored when BRIDGE_KILL_LATCH_ENABLED is off', () => {
  const r = evalSetup({}, { epilogue: STATE, prepare: (home) => {
    mkdirSync(path.join(home, 'wa'), { recursive: true });
    writeFileSync(path.join(home, 'wa', 'kill.latch'), '{}');
  } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(r).latched, false);
});

test('a latch set before start survives restart: the bridge comes up latched', () => {
  const r = evalSetup({ BRIDGE_KILL_LATCH_ENABLED: '1' }, { epilogue: STATE, prepare: (home) => {
    mkdirSync(path.join(home, 'wa'), { recursive: true });
    writeFileSync(path.join(home, 'wa', 'kill.latch'), '{"reason":"test"}');
  } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(r).latched, true);
});

test('archive on without a key refuses to start and never prints key material', () => {
  const r = evalSetup({ BRIDGE_ARCHIVE_ENABLED: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /archive key is missing or invalid/);
});

test('auth on without tokens refuses to start', () => {
  const r = evalSetup({ BRIDGE_AUTH_REQUIRED: '1' });
  assert.notEqual(r.status, 0);
});

test('keychain on (file backend) supplies the archive key without BRIDGE_ARCHIVE_KEY_HEX', () => {
  const r = evalSetup(home => ({ BRIDGE_ARCHIVE_ENABLED: '1', BRIDGE_KEYCHAIN_ENABLED: '1',
    BRIDGE_KEYCHAIN_BACKEND: 'file', BRIDGE_KEYCHAIN_FILE: path.join(home, 'kc', 'keychain.json') }), {
    epilogue: STATE,
    prepare: (home) => {
      mkdirSync(path.join(home, 'kc'), { recursive: true });
      writeFileSync(path.join(home, 'kc', 'keychain.json'), JSON.stringify({ BRIDGE_ARCHIVE_KEY: KEY }));
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(r).archive, true);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(KEY));
});

test('all phase-2 flags on (mocks, temp HOME): setup succeeds and hardening applies owner-only modes', () => {
  const r = evalSetup({ BRIDGE_ARCHIVE_ENABLED: '1', BRIDGE_ARCHIVE_KEY_HEX: KEY, BRIDGE_HISTORY_SYNC_ENABLED: '1',
    BRIDGE_V1_API_ENABLED: '1', BRIDGE_AUTH_REQUIRED: '1', ...TOKENS, BRIDGE_KILL_LATCH_ENABLED: '1',
    BRIDGE_KEYCHAIN_ENABLED: '1', BRIDGE_KEYCHAIN_BACKEND: 'mock', BRIDGE_PERMISSIONS_HARDENING: '1' }, {
    epilogue: STATE,
    inspect: (home) => {
      assert.equal(statSync(path.join(home, 'wa')).mode & 0o777, 0o700);
      for (const f of ['archive.db', 'archive.db-wal', 'archive.db-shm']) {
        const p = path.join(home, 'wa', f);
        if (existsSync(p)) assert.equal(statSync(p).mode & 0o777, 0o600, f);
      }
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(state(r), { archive: true, history: true, latched: false, latchEnabled: true });
});

test('/v1 on with auth off refuses to start', () => {
  const r = evalSetup({ BRIDGE_V1_API_ENABLED: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /BRIDGE_V1_API_ENABLED requires BRIDGE_AUTH_REQUIRED/);
});
